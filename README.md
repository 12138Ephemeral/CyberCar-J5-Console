# CyberCar J5 运动控制台

把原来的 Web Serial 网页版改成原生桌面软件：**Rust + Tauri 2** 后端直接使用操作系统串口 API，前端保留原有指令表、控制逻辑和界面风格。Windows 和 Linux 都不再依赖浏览器的 Web Serial，因此不会出现“Firefox 连不上串口”的问题。

## 为什么原 HTML 在 Linux 火狐连不上

原页面使用 `navigator.serial`（Web Serial API）。该 API 目前只有 Chromium 内核浏览器在安全上下文（HTTPS 或 localhost）下提供；**Firefox 目前没有实现 Web Serial**。所以即使串口权限正常，在 Linux 的 Firefox 里也找不到 `navigator.serial`，这是浏览器能力限制，而不是串口线或驱动的问题。

本项目改为：

- 前端通过 Tauri IPC 调用 Rust 命令；
- Rust 的 `serialport` 库直接枚举和打开 `/dev/ttyUSB*`、`/dev/ttyACM*`、`COMx`；
- WebView 只负责界面，不再需要 Web Serial，也不受 HTTPS 限制；
- 自动识别 CH340/CH343、CP210x、FTDI、PL2303 等常见 USB 串口芯片并显示芯片名称。

## 功能

- 完整的 J5 指令表与安全逻辑（沿用原页面协议：115200 8N1，帧头 `AA 55`，CRC16）；
- 系统串口列表，USB 串口筛选，插拔后“刷新端口”；
- 连接/断开、16 进制收发、状态帧解析、日志与诊断；
- **离线模拟器**：没有接控制板时也能在端口下拉框选择“模拟控制板”测试界面和协议；
- Linux 权限自检：显示是否存在 `/etc/udev/rules.d/60-cybercar-serial.rules`；
- Linux 一键修复串口权限（`pkexec` 弹窗授权）；
- 关闭窗口时自动发送急停/停止帧（0x11）并释放串口。

## 下载与安装

发布页面：[GitHub Releases](https://github.com/12138Ephemeral/CyberCar-J5-Console/releases)。当前版本提供以下文件：

### Windows x64

- `CyberCar.J5.Console_2.0.0_x64-setup.exe`：NSIS 安装包，推荐。安装到当前用户目录，不需要管理员权限；
- `CyberCar.J5.Console_2.0.0_x64_zh-CN.msi`：MSI 安装包，适合集中部署。

安装包内置 WebView2 Bootstrapper（运行环境缺失时会自动安装）。支持 Windows 10 1809+ / Windows 11 x64。

> 如果设备管理器里看不到 COM 口：先确认 USB 线支持数据通信，再安装 CH340/CH343 驱动（WCH 官网）。软件只能识别系统已经识别到的串口，不能替代驱动。

### Linux x64

- `CyberCar.J5.Console_2.0.0_amd64.deb`：Ubuntu / Debian / 衍生版；
- `CyberCar.J5.Console-2.0.0-1.x86_64.rpm`：Fedora / RHEL / openSUSE 等 RPM 系；
- `CyberCar.J5.Console_2.0.0_amd64.AppImage`：免安装，主流 x86_64 桌面发行版可用。

Linux 安装包在 Ubuntu 22.04 上构建（glibc 2.35），建议 Ubuntu 22.04+/Debian 12+/Fedora 36+，并安装 WebKitGTK 4.1 运行库：

```bash
# Debian / Ubuntu
sudo apt install libwebkit2gtk-4.1-0 libayatana-appindicator3-1 libgtk-3-0 librsvg2-2

# Fedora
sudo dnf install webkit2gtk4.1 libayatana-appindicator-gtk3
```

`.deb` / `.rpm` 安装时会把 `60-cybercar-serial.rules` 放进 `/etc/udev/rules.d/`，同时排除 brltty 对通用 CH340/CH341 的误占用，并自动重载 udev，装完插上控制板即可在软件里刷新并连接。

AppImage 不会执行安装脚本，首次使用如果权限提示未修复，点击软件顶部的 **“一键修复串口权限”** 即可（会弹出 polkit 管理员验证框），它会同时处理 udev 权限和 brltty 对 CH340/CH341 的误占用。也可以手动执行：

```bash
sudo <AppImage的路径> --fix-serial-permissions
```

## 串口权限说明

软件自带的 udev 规则内容：

```udev
SUBSYSTEM=="tty", ENV{ID_BUS}=="usb", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
SUBSYSTEM=="tty", KERNEL=="ttyACM*", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
SUBSYSTEM=="tty", KERNEL=="ttyUSB*", MODE="0666", ENV{ID_MM_DEVICE_IGNORE}="1", ENV{ID_MM_PORT_IGNORE}="1"
```

- `MODE="0666"` 让普通用户可读写 USB 串口，避免每次 `sudo chmod`；
- `ID_MM_DEVICE_IGNORE` / `ID_MM_PORT_IGNORE` 让 ModemManager 不去抢占 `/dev/ttyACM*`、`/dev/ttyUSB*`；
- 规则只匹配 USB 串口 / `ttyUSB*` / `ttyACM*`，不影响普通串口终端。

Ubuntu 等发行版自带的 **brltty**（盲文显示服务）会把通用 CH340/CH341 的 USB ID（`1a86:7523`、`1a86:5523`）误认成盲文显示器并抢走串口，导致 CH340 根本不出现为 `/dev/ttyUSB*`。本项目的安装脚本和“一键修复串口权限”会在 `/etc/udev/rules.d/85-brltty.rules` 保留一份规则副本，只注释这两行通用芯片规则，其它盲文设备规则保持不变。修复后请重新插拔控制板。

如需更严格的权限，也可以不使用 0666，而是把用户加入 `dialout` 组后重新登录：

```bash
sudo usermod -aG dialout "$USER"
```

Windows 的 COM 口使用系统用户态 API，一般不存在 Linux 这类设备节点权限问题；只需确保驱动已装好且串口没有被其它串口助手占用。

## 从源码构建

依赖：Node.js 20/22、Rust stable、各平台 Tauri 2 构建依赖。

```bash
npm ci
npm run tauri build
```

Windows 产物在 `src-tauri/target/release/bundle/` 下的 `nsis/`、`msi/`。

Linux 额外需要：

```bash
sudo apt install libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev \
  libxdo-dev libudev-dev libssl-dev build-essential patchelf rpm libfuse2
```

Linux 产物在 `src-tauri/target/release/bundle/` 下的 `deb/`、`rpm/`、`appimage/`。

## 自动构建与发布

`.github/workflows/build.yml` 在以下情况运行：

- 在 Actions 页面手动触发（`workflow_dispatch`）；
- 推送形如 `v2.0.0` 的标签（`v*`）。

会自动构建 Linux（deb/rpm/AppImage）与 Windows（NSIS/MSI）安装包。推送版本标签时，所有安装包会自动汇总到 GitHub Release。

```bash
git tag v2.0.0
git push origin v2.0.0
```

## 目录结构

```
src/                    前端界面（index.html + main.js）
src-tauri/src/lib.rs    串口、权限、模拟器、Tauri 命令
src-tauri/linux/        udev 规则与安装后脚本
src-tauri/icons/        应用图标
scripts/make_icons.py   图标生成脚本
.github/workflows/      跨平台构建/发布工作流
```

## 协议与硬件说明

帧格式、命令字和字段含义沿用原始《CyberCar-V2-J5-串口指令表》页面；默认串口参数 115200、8 数据位、无校验、1 停止位。模拟器只用于界面/协议演示，不会打开真实串口。
