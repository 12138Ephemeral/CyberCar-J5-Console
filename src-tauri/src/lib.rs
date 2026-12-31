use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Serialize;
use serialport::{DataBits, FlowControl, Parity, SerialPort, SerialPortType, StopBits};
use tauri::{AppHandle, Emitter, Manager, State};

const SIM_PATH: &str = "SIM-CyberCar-V2";
const RULE_PATH: &str = "/etc/udev/rules.d/60-cybercar-serial.rules";
#[cfg(target_os = "linux")]
const BRLTTY_ETC_RULE: &str = "/etc/udev/rules.d/85-brltty.rules";
#[cfg(target_os = "linux")]
const BRLTTY_SYSTEM_RULES: [&str; 2] = [
    "/usr/lib/udev/rules.d/85-brltty.rules",
    "/lib/udev/rules.d/85-brltty.rules",
];
#[cfg(target_os = "linux")]
const RULE_CONTENT: &str = "# CyberCar J5 Console: allow local users to access USB serial adapters\n\
SUBSYSTEM==\"tty\", ENV{ID_BUS}==\"usb\", MODE=\"0666\", ENV{ID_MM_DEVICE_IGNORE}=\"1\", ENV{ID_MM_PORT_IGNORE}=\"1\"\n\
SUBSYSTEM==\"tty\", KERNEL==\"ttyACM*\", MODE=\"0666\", ENV{ID_MM_DEVICE_IGNORE}=\"1\", ENV{ID_MM_PORT_IGNORE}=\"1\"\n\
SUBSYSTEM==\"tty\", KERNEL==\"ttyUSB*\", MODE=\"0666\", ENV{ID_MM_DEVICE_IGNORE}=\"1\", ENV{ID_MM_PORT_IGNORE}=\"1\"\n";

#[derive(Debug, Serialize)]
struct ApiError {
    code: String,
    message: String,
}

impl ApiError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

type ApiResult<T> = Result<T, ApiError>;

#[derive(Default)]
struct AppState {
    port: Mutex<Option<OpenPort>>,
}

struct OpenPort {
    #[allow(dead_code)]
    path: String,
    writer: Option<Arc<Mutex<Box<dyn SerialPort>>>>,
    stop: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
    sim: Option<Arc<Mutex<SimState>>>,
}

impl AppState {
    /// Close the active port. Real ports get a final 0x11 stop frame so the
    /// board never keeps driving because the app vanished or the page closed.
    fn shutdown(&self, send_stop: bool) {
        let port = match self.port.lock() {
            Ok(mut guard) => guard.take(),
            Err(poisoned) => poisoned.into_inner().take(),
        };
        let Some(port) = port else { return };
        if send_stop {
            if let Some(writer) = &port.writer {
                if let Ok(mut writer) = writer.lock() {
                    let _ = writer.write_all(&build_frame(0, 0x11, &[]));
                    let _ = writer.flush();
                }
            }
        }
        port.stop.store(true, Ordering::SeqCst);
        if let Some(reader) = port.reader {
            let _ = reader.join();
        }
    }
}

#[derive(Serialize, Clone)]
struct PortInfo {
    path: String,
    label: String,
    kind: String,
    accessible: bool,
    simulated: bool,
    product: Option<String>,
    chip: Option<String>,
    vid: Option<u16>,
    pid: Option<u16>,
}

#[derive(Serialize)]
struct SystemInfo {
    os: &'static str,
    arch: &'static str,
    version: String,
    is_linux: bool,
    udev_rule_installed: bool,
    pkexec_path: Option<String>,
}

fn error_chain(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = vec![err.to_string()];
    let mut source = err.source();
    while let Some(item) = source {
        parts.push(item.to_string());
        source = item.source();
    }
    parts.join(": ")
}

#[cfg(unix)]
fn is_accessible(path: &str) -> bool {
    use std::ffi::CString;
    match CString::new(path) {
        Ok(path) => unsafe { libc::access(path.as_ptr(), libc::R_OK | libc::W_OK) == 0 },
        Err(_) => false,
    }
}

#[cfg(not(unix))]
fn is_accessible(_path: &str) -> bool {
    true
}

fn chip_name(vid: u16, pid: u16) -> Option<String> {
    match (vid, pid) {
        (0x1a86, 0x7523) | (0x1a86, 0x5523) => Some("CH340".to_string()),
        (0x1a86, 0x55d2) | (0x1a86, 0x55d3) | (0x1a86, 0x55d4) => Some("CH343/CH9102".to_string()),
        (0x10c4, _) => Some("CP210x".to_string()),
        (0x0403, _) => Some("FTDI".to_string()),
        (0x067b, _) => Some("PL2303".to_string()),
        (0x2341, _) | (0x2a03, _) => Some("Arduino".to_string()),
        _ => None,
    }
}

fn find_pkexec() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    std::env::var_os("PATH")
        .and_then(|paths| {
            std::env::split_paths(&paths)
                .map(|dir| dir.join("pkexec"))
                .find(|candidate| candidate.is_file())
        })
        .map(|path| path.to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// Protocol helpers (identical framing to the original Web Serial page)
// ---------------------------------------------------------------------------

fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &byte in data {
        crc ^= (byte as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}

/// `seq` is the transaction counter, the command byte is swapped for the reply
/// since callers pass `cmd | 0x80` when answering.
fn build_frame(seq: u8, cmd: u8, data: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(data.len() + 4);
    body.push(0x01);
    body.push(seq);
    body.push(cmd);
    body.push(data.len() as u8);
    body.extend_from_slice(data);
    let crc = crc16(&body);
    let mut frame = Vec::with_capacity(body.len() + 6);
    frame.extend_from_slice(&[0xAA, 0x55]);
    frame.extend_from_slice(&body);
    frame.extend_from_slice(&crc.to_le_bytes());
    frame.extend_from_slice(&[0x0D, 0x0A]);
    frame
}

// ---------------------------------------------------------------------------
// Offline simulator (lets the UI be demonstrated/tested without hardware)
// ---------------------------------------------------------------------------

struct SimState {
    buffer: Vec<u8>,
    counts: [i32; 4],
    speeds: [i32; 4],
    pwms: [i16; 4],
    aux: u8,
    yb: BTreeMap<u8, u16>,
    zl: BTreeMap<u8, u16>,
}

impl Default for SimState {
    fn default() -> Self {
        let mut yb = BTreeMap::new();
        yb.insert(1, 2048);
        yb.insert(2, 2048);
        let mut zl = BTreeMap::new();
        zl.insert(0, 1500);
        zl.insert(1, 1500);
        Self {
            buffer: Vec::new(),
            counts: [0; 4],
            speeds: [0; 4],
            pwms: [0; 4],
            aux: 0,
            yb,
            zl,
        }
    }
}

fn sim_servo(map: &mut BTreeMap<u8, u16>, data: &[u8]) -> Vec<u8> {
    match data.first().copied().unwrap_or(0xFF) {
        0 if data.len() >= 6 => {
            let pos = u16::from_le_bytes([data[2], data[3]]);
            map.insert(data[1], pos);
            vec![0]
        }
        1 if data.len() >= 2 => {
            let id = data[1];
            match map.get(&id) {
                Some(pos) => vec![0, *pos as u8, (*pos >> 8) as u8, 0],
                None => vec![5],
            }
        }
        2 if data.len() >= 3 => {
            let old = data[1];
            let new = data[2];
            match map.remove(&old) {
                Some(pos) => {
                    map.insert(new, pos);
                    vec![0]
                }
                None => vec![5],
            }
        }
        _ => vec![1],
    }
}

impl SimState {
    fn take_frames(&mut self, data: &[u8]) -> Vec<Vec<u8>> {
        self.buffer.extend_from_slice(data);
        let mut frames = Vec::new();
        loop {
            if self.buffer.len() < 2 {
                break;
            }
            if self.buffer[0] != 0xAA || self.buffer[1] != 0x55 {
                self.buffer.remove(0);
                continue;
            }
            if self.buffer.len() < 6 {
                break;
            }
            let len = self.buffer[5] as usize;
            if self.buffer[2] != 0x01 || len > 48 {
                self.buffer.remove(0);
                continue;
            }
            let total = len + 10;
            if self.buffer.len() < total {
                break;
            }
            if self.buffer[total - 2] != 0x0D || self.buffer[total - 1] != 0x0A {
                self.buffer.remove(0);
                continue;
            }
            let frame: Vec<u8> = self.buffer.drain(..total).collect();
            frames.push(frame);
        }
        frames
    }

    /// Returns (sequence, response command, data) for one valid request frame.
    fn respond(&mut self, frame: &[u8]) -> (u8, u8, Vec<u8>) {
        let seq = frame[3];
        let cmd = frame[4];
        let len = frame[5] as usize;
        let data = &frame[6..6 + len];
        let payload = match cmd {
            0x01 => vec![0, 2, 0, 0, 4],
            0x10 => {
                if data.len() != 8 {
                    vec![1]
                } else {
                    for i in 0..4 {
                        self.pwms[i] = i16::from_le_bytes([data[i * 2], data[i * 2 + 1]]);
                    }
                    vec![0]
                }
            }
            0x11 => {
                self.pwms = [0; 4];
                vec![0]
            }
            0x12 => {
                for i in 0..4 {
                    self.speeds[i] = self.pwms[i] as i32 * 10;
                    self.counts[i] = self.counts[i].wrapping_add(self.speeds[i] / 4);
                }
                let mut state = vec![0u8; 42];
                state[0] = 1;
                state[1] = self.aux;
                for i in 0..4 {
                    state[2 + i * 4..2 + i * 4 + 4].copy_from_slice(&self.counts[i].to_le_bytes());
                    state[18 + i * 4..18 + i * 4 + 4]
                        .copy_from_slice(&self.speeds[i].to_le_bytes());
                    state[34 + i * 2..34 + i * 2 + 2]
                        .copy_from_slice(&self.pwms[i].to_le_bytes());
                }
                let mut payload = Vec::with_capacity(43);
                payload.push(0);
                payload.extend_from_slice(&state);
                payload
            }
            0x13 => {
                self.counts = [0; 4];
                vec![0]
            }
            0x20 => {
                if data.len() >= 1 {
                    self.aux = data[0] & 3;
                }
                vec![0]
            }
            0x30 => sim_servo(&mut self.yb, data),
            0x31 => sim_servo(&mut self.zl, data),
            _ => vec![3],
        };
        (seq, cmd | 0x80, payload)
    }
}

// ---------------------------------------------------------------------------
// Serial backend
// ---------------------------------------------------------------------------

fn list_ports_impl() -> ApiResult<Vec<PortInfo>> {
    let found = serialport::available_ports()
        .map_err(|error| ApiError::new("enumeration", format!("枚举串口失败：{}", error_chain(&error))))?;
    let mut ports = Vec::with_capacity(found.len() + 1);
    for port in found {
        let path = port.port_name;
        let mut info = PortInfo {
            label: path.clone(),
            path: path.clone(),
            kind: "other".to_string(),
            accessible: is_accessible(&path),
            simulated: false,
            product: None,
            chip: None,
            vid: None,
            pid: None,
        };
        if let SerialPortType::UsbPort(usb) = port.port_type {
            let chip = chip_name(usb.vid, usb.pid);
            let product = usb.product.clone();
            let description = product
                .clone()
                .or_else(|| usb.manufacturer.clone())
                .unwrap_or_else(|| "USB 串口".to_string());
            info.label = format!(
                "{} · {} ({:04x}:{:04x}){}",
                path,
                description,
                usb.vid,
                usb.pid,
                chip.as_ref().map(|chip| format!(" [{chip}]")).unwrap_or_default()
            );
            info.kind = "usb".to_string();
            info.product = product;
            info.chip = chip;
            info.vid = Some(usb.vid);
            info.pid = Some(usb.pid);
        }
        ports.push(info);
    }
    ports.sort_by(|a, b| a.path.cmp(&b.path));
    ports.push(PortInfo {
        path: SIM_PATH.to_string(),
        label: "模拟控制板 · 离线演示（无需硬件）".to_string(),
        kind: "usb".to_string(),
        accessible: true,
        simulated: true,
        product: Some("CyberCar 模拟器".to_string()),
        chip: Some("模拟".to_string()),
        vid: None,
        pid: None,
    });
    Ok(ports)
}

fn map_open_error(path: &str, error: &serialport::Error) -> ApiError {
    let text = error_chain(error);
    let lower = text.to_lowercase();
    let denied = lower.contains("permission denied")
        || lower.contains("access is denied")
        || lower.contains("拒绝访问")
        || lower.contains("权限");
    let not_found = lower.contains("not found")
        || lower.contains("no such file")
        || lower.contains("找不到")
        || lower.contains("不存在");
    if denied {
        ApiError::new(
            "permission",
            format!(
                "没有访问 {path} 的权限。Linux 请点击“一键修复串口权限”；也可以把当前用户加入 dialout 组后重新登录。原始错误：{text}"
            ),
        )
    } else if not_found {
        ApiError::new(
            "not_found",
            format!("找不到串口 {path}。请检查 USB 线、CH340 驱动以及设备是否已插好。原始错误：{text}"),
        )
    } else {
        ApiError::new(
            "io",
            format!(
                "无法打开 {path}：{text}。请确认设备未被串口助手占用，并检查 CH340/CH343 驱动。"
            ),
        )
    }
}

fn open_real(app: AppHandle, path: &str, baud: u32) -> ApiResult<OpenPort> {
    if !is_accessible(path) {
        return Err(ApiError::new(
            "permission",
            format!(
                "当前用户没有访问 {path} 的权限。请点击“一键修复串口权限”写入 udev 规则；也可以把当前用户加入 dialout 组后重新登录。"
            ),
        ));
    }
    let port = serialport::new(path, baud)
        .data_bits(DataBits::Eight)
        .parity(Parity::None)
        .stop_bits(StopBits::One)
        .flow_control(FlowControl::None)
        .timeout(Duration::from_millis(40))
        .open()
        .map_err(|error| map_open_error(path, &error))?;

    let mut reader = port.try_clone().map_err(|error| {
        ApiError::new(
            "io",
            format!("无法创建串口读取句柄：{}", error_chain(&error)),
        )
    })?;
    let writer = Arc::new(Mutex::new(port));
    let stop = Arc::new(AtomicBool::new(false));
    let stop_reader = stop.clone();
    let event_app = app.clone();

    let reader_thread = thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            if stop_reader.load(Ordering::SeqCst) {
                break;
            }
            match reader.read(&mut buffer) {
                Ok(0) => {
                    let _ = event_app.emit(
                        "serial-closed",
                        serde_json::json!({ "message": "串口返回 0 字节，设备可能已断开" }),
                    );
                    break;
                }
                Ok(count) => {
                    let _ = event_app.emit("serial-data", buffer[..count].to_vec());
                }
                Err(error) => match error.kind() {
                    std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::Interrupted => continue,
                    _ => {
                        let _ = event_app.emit(
                            "serial-closed",
                            serde_json::json!({ "message": format!("读取失败：{error}") }),
                        );
                        break;
                    }
                },
            }
        }
    });

    Ok(OpenPort {
        path: path.to_string(),
        writer: Some(writer),
        stop,
        reader: Some(reader_thread),
        sim: None,
    })
}

// ---------------------------------------------------------------------------
// Commands exposed to the webview
// ---------------------------------------------------------------------------

#[tauri::command]
fn system_info(app: AppHandle) -> SystemInfo {
    SystemInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        version: app.package_info().version.to_string(),
        is_linux: cfg!(target_os = "linux"),
        udev_rule_installed: cfg!(target_os = "linux") && Path::new(RULE_PATH).exists(),
        pkexec_path: find_pkexec(),
    }
}

#[tauri::command]
fn list_ports() -> ApiResult<Vec<PortInfo>> {
    list_ports_impl()
}

#[tauri::command]
fn open_port(state: State<'_, AppState>, app: AppHandle, path: String, baud: u32) -> ApiResult<()> {
    if !(300..=4_000_000).contains(&baud) {
        return Err(ApiError::new("invalid", format!("不支持的波特率：{baud}")));
    }
    let mut guard = state
        .port
        .lock()
        .map_err(|_| ApiError::new("io", "串口状态锁失败，请重启程序"))?;
    if guard.is_some() {
        return Err(ApiError::new("busy", "已有串口处于打开状态，请先断开。"));
    }
    if path == SIM_PATH {
        *guard = Some(OpenPort {
            path,
            writer: None,
            stop: Arc::new(AtomicBool::new(false)),
            reader: None,
            sim: Some(Arc::new(Mutex::new(SimState::default()))),
        });
        return Ok(());
    }
    let opened = open_real(app, &path, baud)?;
    *guard = Some(opened);
    Ok(())
}

#[tauri::command]
fn write_port(state: State<'_, AppState>, app: AppHandle, data: Vec<u8>) -> ApiResult<()> {
    let (writer, sim) = {
        let guard = state
            .port
            .lock()
            .map_err(|_| ApiError::new("io", "串口状态锁失败，请重启程序"))?;
        match &*guard {
            Some(port) => (port.writer.clone(), port.sim.clone()),
            None => return Err(ApiError::new("not_open", "串口未打开。")),
        }
    };

    if let Some(sim) = sim {
        let responses = {
            let mut guard = sim
                .lock()
                .map_err(|_| ApiError::new("io", "模拟器状态锁失败"))?;
            let frames = guard.take_frames(&data);
            frames.iter().map(|frame| guard.respond(frame)).collect::<Vec<_>>()
        };
        for (seq, cmd, payload) in responses {
            let frame = build_frame(seq, cmd, &payload);
            app.emit("serial-data", frame)
                .map_err(|error| ApiError::new("io", format!("无法发送串口事件：{error}")))?;
        }
        return Ok(());
    }

    let writer = writer.ok_or_else(|| ApiError::new("not_open", "串口未打开。"))?;
    let mut writer = writer
        .lock()
        .map_err(|_| ApiError::new("io", "串口写入锁失败，请重新连接。"))?;
    writer
        .write_all(&data)
        .map_err(|error| ApiError::new("io", format!("写入失败：{}", error_chain(&error))))?;
    let _ = writer.flush();
    Ok(())
}

#[tauri::command]
fn close_port(state: State<'_, AppState>) -> ApiResult<()> {
    state.shutdown(true);
    Ok(())
}

// ---------------------------------------------------------------------------
// Linux permissions
// ---------------------------------------------------------------------------

/// Comment out the generic CH340/CH341 entries in BRLTTY's udev rules. Ubuntu
/// ships a rule matching `1a86/7523` that makes BRLTTY claim CH340 adapters, so
/// the serial port never appears as `/dev/ttyUSB*`. We keep all Braille devices
/// working and only disable the two generic USB-serial IDs.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn comment_brltty_ch340(content: &str) -> (String, bool) {
    let mut changed = false;
    let mut output = String::with_capacity(content.len() + 128);
    for line in content.lines() {
        let trimmed = line.trim_start();
        let lower = line.to_ascii_lowercase();
        let generic_ch340 = lower.contains("1a86/7523") || lower.contains("1a86/5523");
        if !trimmed.starts_with('#') && generic_ch340 {
            output.push_str("# Disabled by CyberCar J5 Console: ");
            output.push_str(line);
            changed = true;
        } else {
            output.push_str(line);
        }
        output.push('\n');
    }
    (output, changed)
}

#[cfg(target_os = "linux")]
fn disable_brltty_ch340() -> Result<bool, String> {
    use std::os::unix::fs::PermissionsExt;

    let etc = Path::new(BRLTTY_ETC_RULE);
    let (source, content) = if etc.exists() {
        (
            etc.to_path_buf(),
            std::fs::read_to_string(etc)
                .map_err(|error| format!("读取 {BRLTTY_ETC_RULE} 失败：{error}"))?,
        )
    } else {
        let Some(source) = BRLTTY_SYSTEM_RULES
            .iter()
            .map(Path::new)
            .find(|path| path.exists())
        else {
            return Ok(false);
        };
        (
            source.to_path_buf(),
            std::fs::read_to_string(source).map_err(|error| {
                format!("读取 {} 失败：{error}", source.display())
            })?,
        )
    };

    let (updated, changed) = comment_brltty_ch340(&content);
    if !changed {
        return Ok(false);
    }
    if let Some(parent) = etc.parent() {
        std::fs::create_dir_all(parent).map_err(|error| {
            format!("创建 {} 失败：{error}", parent.display())
        })?;
    }
    // Keep an admin-owned override in /etc intact; only the CH340 lines are touched.
    std::fs::write(etc, updated).map_err(|error| {
        format!(
            "写入 {BRLTTY_ETC_RULE} 失败：{error}（来源：{}）",
            source.display()
        )
    })?;
    let _ = std::fs::set_permissions(etc, std::fs::Permissions::from_mode(0o644));
    Ok(true)
}

/// Install the udev rule directly. Invoked by `pkexec <binary> --fix-serial-permissions`
/// or by the user as root (`sudo ... --fix-serial-permissions`). It never opens a GUI.
pub fn fix_permissions_direct() -> Result<String, String> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(RULE_PATH, RULE_CONTENT)
            .map_err(|error| format!("写入 {RULE_PATH} 失败：{error}（需要 root 权限）"))?;
        let _ = std::fs::set_permissions(RULE_PATH, std::fs::Permissions::from_mode(0o644));
        let brltty_fixed = disable_brltty_ch340()?;
        for args in [
            vec!["control", "--reload-rules"],
            vec!["trigger", "--subsystem-match=tty"],
            vec!["settle"],
        ] {
            let _ = Command::new("udevadm").args(args).status();
        }
        if let Ok(entries) = std::fs::read_dir("/dev") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.starts_with("ttyUSB") || name.starts_with("ttyACM") {
                    let _ = std::fs::set_permissions(entry.path(), std::fs::Permissions::from_mode(0o666));
                }
            }
        }
        Ok(if brltty_fixed {
            "串口权限规则已安装，当前 USB 串口已允许所有本地用户读写；同时已避免 brltty 抢占 CH340 串口。请重新插拔控制板。".to_string()
        } else {
            "串口权限规则已安装，当前 USB 串口已允许所有本地用户读写。".to_string()
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        Err("一键修复串口权限仅适用于 Linux；Windows 上的 COM 端口不需要该操作。".to_string())
    }
}

#[tauri::command]
fn fix_permissions() -> ApiResult<()> {
    if !cfg!(target_os = "linux") {
        return Err(ApiError::new(
            "unsupported",
            "一键修复串口权限仅适用于 Linux；Windows 上的 COM 端口不需要该操作。",
        ));
    }
    // An AppImage runs from a FUSE mount that root may not be able to traverse.
    // The AppImage runtime exports the outer .AppImage file in $APPIMAGE, so
    // re-run that file under pkexec instead of current_exe().
    let exe = std::env::var_os("APPIMAGE")
        .map(std::path::PathBuf::from)
        .filter(|path| path.is_file())
        .or_else(|| std::env::current_exe().ok());
    let pkexec = find_pkexec().ok_or_else(|| {
        let exe = exe
            .as_ref()
            .map(|path| path.to_string_lossy().to_string())
            .unwrap_or_else(|| "当前程序".to_string());
        ApiError::new(
            "no_pkexec",
            format!(
                "未找到 pkexec（polkit）。请打开终端执行：sudo \"{exe}\" --fix-serial-permissions"
            ),
        )
    })?;
    let exe = exe
        .ok_or_else(|| ApiError::new("io", "无法确定当前程序路径。"))?;
    let output = Command::new(&pkexec)
        .arg(&exe)
        .arg("--fix-serial-permissions")
        .output()
        .map_err(|error| {
            ApiError::new("io", format!("无法运行 pkexec：{error}"))
        })?;
    if output.status.success() {
        thread::sleep(Duration::from_millis(400));
        Ok(())
    } else {
        let code = output.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stderr = stderr.trim();
        let message = match code {
            126 | 127 => {
                format!("未获得管理员授权（退出码 {code}）。请重试，并在系统弹窗中输入管理员密码。")
            }
            _ if stderr.is_empty() => format!("配置串口权限失败（退出码 {code}）。"),
            _ => format!("配置串口权限失败（退出码 {code}）：{stderr}"),
        };
        Err(ApiError::new("fix_failed", message))
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

pub fn run() {
    if std::env::args().any(|arg| arg == "--fix-serial-permissions") {
        match fix_permissions_direct() {
            Ok(message) => {
                println!("{message}");
                std::process::exit(0);
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }

    tauri::Builder::default()
        .manage(AppState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                window.state::<AppState>().shutdown(true);
            }
        })
        .invoke_handler(tauri::generate_handler![
            system_info,
            list_ports,
            open_port,
            write_port,
            close_port,
            fix_permissions
        ])
        .run(tauri::generate_context!())
        .expect("error while running CyberCar J5 Console");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crc16_matches_ccitt_false_check_value() {
        assert_eq!(crc16(b"123456789"), 0x29B1);
    }

    #[test]
    fn simulator_parses_and_answers_version_frame() {
        let mut sim = SimState::default();
        let request = build_frame(7, 0x01, &[]);
        let frames = sim.take_frames(&request);
        assert_eq!(frames.len(), 1);
        let (seq, cmd, payload) = sim.respond(&frames[0]);
        assert_eq!((seq, cmd, payload), (7, 0x81, vec![0, 2, 0, 0, 4]));
    }

    #[test]
    fn simulator_accepts_zero_length_stop_frame() {
        let mut sim = SimState::default();
        let request = build_frame(9, 0x11, &[]);
        let frames = sim.take_frames(&request);
        assert_eq!(frames.len(), 1);
        let (seq, cmd, payload) = sim.respond(&frames[0]);
        assert_eq!((seq, cmd, payload), (9, 0x91, vec![0]));
    }

    #[test]
    fn simulator_status_payload_has_result_prefix() {
        let mut sim = SimState::default();
        let frames = sim.take_frames(&build_frame(3, 0x12, &[]));
        let (seq, cmd, payload) = sim.respond(&frames[0]);
        assert_eq!((seq, cmd), (3, 0x92));
        assert_eq!(payload.len(), 43);
        assert_eq!(payload[0], 0);
    }

    #[test]
    fn simulator_servo_read_has_result_prefix() {
        let mut sim = SimState::default();
        let frames = sim.take_frames(&build_frame(4, 0x30, &[1, 1]));
        let (seq, cmd, payload) = sim.respond(&frames[0]);
        assert_eq!((seq, cmd), (4, 0xB0));
        assert_eq!(payload, vec![0, 0, 8, 0]);
    }

    #[test]
    fn brltty_ch340_rules_are_commented_but_other_braille_rules_survive() {
        let input = "# comment 1a86/7523 should stay\n\
ENV{PRODUCT}==\"1a86/7523/*\", ENV{BRLTTY_BRAILLE_DRIVER}=\"bm\", GOTO=\"brltty_usb_run\"\n\
ENV{PRODUCT}==\"1a86/5523/*\", ENV{BRLTTY_BRAILLE_DRIVER}=\"bm\", GOTO=\"brltty_usb_run\"\n\
ENV{PRODUCT}==\"10c4/ea60/*\", ENV{BRLTTY_BRAILLE_DRIVER}=\"bm\", GOTO=\"brltty_usb_run\"\n";
        let (output, changed) = comment_brltty_ch340(input);
        assert!(changed);
        assert!(output.contains("# comment 1a86/7523 should stay"));
        assert!(output.contains("# Disabled by CyberCar J5 Console: ENV{PRODUCT}==\"1a86/7523/*\""));
        assert!(output.contains("# Disabled by CyberCar J5 Console: ENV{PRODUCT}==\"1a86/5523/*\""));
        assert!(output.contains("ENV{PRODUCT}==\"10c4/ea60/*\""));
        let (again, changed_again) = comment_brltty_ch340(&output);
        assert!(!changed_again);
        assert_eq!(again, output);
    }

    #[test]
    fn frame_layout_matches_protocol() {
        let frame = build_frame(1, 0x01, &[]);
        assert_eq!(&frame[..6], &[0xAA, 0x55, 0x01, 0x01, 0x01, 0x00]);
        assert_eq!(&frame[frame.len() - 2..], &[0x0D, 0x0A]);
        let expected = crc16(&[0x01, 0x01, 0x01, 0x00]).to_le_bytes();
        assert_eq!(&frame[6..8], &expected);
    }
}
