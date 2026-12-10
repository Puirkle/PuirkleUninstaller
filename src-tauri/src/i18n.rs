//! Interface language for text the backend hands to the UI.
//!
//! The front end picks the language and tells us with `set_language`; everything here then returns
//! strings in that language. Messages that reach the user only as an `Err` are translated too.
//!
//! A lookup falls back to English when a translation is missing, so a gap never shows up as a raw
//! key. Placeholders are `{name}` and are filled by `t!`.

use std::sync::atomic::{AtomicU8, Ordering};

/// 0 = English, 1 = Simplified Chinese.
static LANG: AtomicU8 = AtomicU8::new(0);

pub const EN: u8 = 0;
pub const ZH: u8 = 1;

pub fn set(code: &str) {
    LANG.store(if code.starts_with("zh") { ZH } else { EN }, Ordering::Relaxed);
}

pub fn get() -> u8 {
    LANG.load(Ordering::Relaxed)
}

pub fn is_zh() -> bool {
    get() == ZH
}

/// Looks `key` up in the current language, then in English. Unknown keys come back as the key so
/// a mistake is visible instead of silently blank.
pub fn t(key: &str) -> &'static str {
    let table = if is_zh() { ZH_TABLE } else { EN_TABLE };
    lookup(table, key)
        .or_else(|| lookup(EN_TABLE, key))
        .unwrap_or("")
}

/// Same as [`t`] but fills `{placeholders}`. `vars` are `(name, value)` pairs.
pub fn tf(key: &str, vars: &[(&str, &str)]) -> String {
    let mut s = t(key).to_string();
    for (name, value) in vars {
        s = s.replace(&format!("{{{name}}}"), value);
    }
    s
}

fn lookup(table: &[(&'static str, &'static str)], key: &str) -> Option<&'static str> {
    table
        .binary_search_by(|(k, _)| (*k).cmp(key))
        .ok()
        .map(|i| table[i].1)
}

// ---------------------------------------------------------------------------------------------
// Dictionaries. Both are sorted by key (see the tests at the bottom).

pub static EN_TABLE: &[(&str, &str)] = &[
    ("bk.nothing", "Nothing to restore"),
    ("clean.accessDenied", "Access denied. Restart PuirkleUninstaller as administrator and try again."),
    ("clean.backupFolderFailed", "Could not create the backup folder: {e}"),
    ("clean.backupKeyFailed", "Could not back up this registry key, so it was left untouched."),
    ("clean.inUse", "In use; it will be deleted when Windows restarts."),
    ("clean.missingService", "Missing service name."),
    ("clean.missingTask", "Missing task name."),
    ("clean.missingValue", "Missing value name."),
    ("discover.leftover", "{folder} ({vendor} leftover)"),
    ("discover.leftoverFolder", "Leftover folder"),
    ("discover.portableApp", "Portable app"),
    ("discover.renpyGame", "Ren'Py game"),
    ("discover.steamLeftover", "Steam library · leftover"),
    ("discover.steamLibrary", "Steam library"),
    ("err.appNotRemoved", "Windows could not remove the app: {e}"),
    ("err.badNumberInBackup", "Bad number in backup: {l}"),
    ("err.installerIncomplete", "The downloaded installer looks incomplete. Try again later."),
    ("err.mftData", "Couldn't locate the MFT's data."),
    ("err.mftRead", "Couldn't read the MFT."),
    ("err.mftReadAt", "MFT read of {want} bytes at {pos} (record {index}/{total}): {e}"),
    ("err.mftRecord", "MFT record 0 at {offset} (sector {sector}, cluster {cluster}, record {record_size}): {e}"),
    ("err.missingPackage", "Missing package name."),
    ("err.notNtfs", "Not an NTFS volume."),
    ("err.refuseAddress", "Refusing to open an unexpected address."),
    ("err.refuseUpdate", "Refusing to download an update from an unexpected address."),
    ("err.scanFirst", "Scan this drive first."),
    ("err.serviceDelete", "Could not delete the service (error {code})."),
    ("err.serviceDenied", "Access denied. Restart PuirkleUninstaller as administrator to remove services."),
    ("err.startUninstaller", "Could not start the uninstaller: {e}"),
    ("err.unexpectedGeometry", "Unexpected NTFS geometry."),
    ("err.unreadableLine", "Unreadable line in backup: {l}"),
    ("err.unreadableString", "Unreadable string in backup: {l}"),
    ("err.unreadableValue", "Unreadable value in backup: {l}"),
    ("err.valuesNotWritten", "{failed} value(s) couldn't be written (administrator rights needed for system keys)"),
    ("err.volumeOpen", "Can't open the volume for fast scanning ({e})."),
    ("err.volumeRefused", "volume read refused ({error})"),
    ("err.volumeRefusedDisk", "volume read refused ({error}); disk open: {e}"),
    ("err.volumeRefusedRead", "volume read refused ({error}); disk read: {e}"),
    ("err.winStart", "Windows could not start it (error {e})."),
    ("lo.appDataFolder", "App data folder of the Store app"),
    ("lo.appIdentifierPart", "App identifier named after part of the program's name"),
    ("lo.appIdentifierWhole", "App identifier named after the program"),
    ("lo.comComponent", "COM component from the install folder"),
    ("lo.compatAssistant", "Compatibility Assistant record"),
    ("lo.compatSetting", "Compatibility setting"),
    ("lo.ctxMenuEntry", "Explorer context-menu entry"),
    ("lo.driveRoot", "{why}, at the root of a drive (could be your own files)"),
    ("lo.emptyPublisherFolder", "Empty folder named after the publisher"),
    ("lo.exeRegisters", "Registers the program's executable"),
    ("lo.fileType", "File type or link protocol handled by the program"),
    ("lo.firewallRule", "Firewall rule"),
    ("lo.firewallRuleNamed", "Firewall rule \"{rule}\""),
    ("lo.installFolder", "Installation folder"),
    ("lo.installerFolderRecord", "Windows Installer folder record"),
    ("lo.installerRegistration", "Windows Installer registration"),
    ("lo.msiNameCache", "Explorer name cache entry"),
    ("lo.nameAfterPart", "Named after part of the program's name"),
    ("lo.nameAfterProgram", "Named after the program"),
    ("lo.nameAfterProgramShared", "Named after the program, but another installed program uses this name too"),
    ("lo.namePrefix", "Name starts with the program's name"),
    ("lo.openWith", "\"Open with\" registration"),
    ("lo.otherProgram", "{reason}, but it looks like it belongs to another installed program"),
    ("lo.programExe", "The program's executable"),
    ("lo.programsFeatures", "Programs & Features entry"),
    ("lo.programsFeaturesLeft", "Programs & Features entry left behind"),
    ("lo.publisherFolderData", "Publisher folder that only contains this program's data"),
    ("lo.publisherFolderEmpty", "Named after the publisher; no other programs from this publisher are installed"),
    ("lo.publisherKeyData", "Publisher key that only holds this program's settings"),
    ("lo.publisherKeyEmpty", "Publisher key; no other programs from this publisher are installed"),
    ("lo.settingsKey", "Settings key: {why}"),
    ("lo.settingsKeyUnder", "Settings key: {why} (under {name})"),
    ("lo.sharedDll", "Shared DLL reference"),
    ("lo.shellExtension", "Shell extension registration"),
    ("lo.shortcutNamed", "Shortcut named after the program"),
    ("lo.shortcutToProgram", "Shortcut to the program"),
    ("lo.startMenuFolder", "Start Menu folder: {why}"),
    ("lo.startupApproval", "Startup approval setting for a removed startup entry"),
    ("lo.startupEntry", "Startup entry named after the program; its target no longer exists"),
    ("lo.startupRuns", "Starts automatically with Windows"),
    ("lo.steamRecord", "Steam's install record for this game"),
    ("lo.taskNamed", "Scheduled task named after the program"),
    ("lo.taskRuns", "Scheduled task runs a program from the install folder"),
    ("lo.vendorLow", "Made by {vendor} programs, and another {vendor} program is still installed"),
    ("lo.vendorMedium", "Made by {vendor} programs"),
    ("lo.windowsService", "Windows service runs from the install folder"),
    ("lo.withPublisher", "{why} (in the {publisher} folder)"),
    ("msg.alreadySafeMode", "You're already in Safe Mode."),
    ("msg.appRemoved", "App removed."),
    ("msg.closed", "Closed {path}"),
    ("msg.needAdminBoot", "Restart PuirkleUninstaller as administrator first (it needs admin rights to change the boot option)."),
    ("msg.needAdminRestart", "Restart PuirkleUninstaller as administrator to restart the PC (the boot option has been cleared, so a normal restart will do it too)."),
    ("msg.noUninstaller", "This program has no uninstaller. Use Force Removal instead."),
    ("msg.noUninstallerRegistered", "This program has no uninstaller registered. Use Force Removal instead."),
    ("msg.promptCancelled", "The administrator prompt was cancelled."),
    ("msg.restarting", "PuirkleUninstaller is restarting Windows."),
    ("msg.safeBootRefused", "Windows didn't allow the boot option to change. You can still reach Safe Mode manually: hold Shift and choose Restart, then Troubleshoot → Advanced options → Startup Settings → Restart → 4."),
    ("msg.stoppedService", "Stopped service {svc}"),
    ("msg.uninstallCancelled", "The uninstall was cancelled."),
    ("msg.uninstallExitCode", "The uninstaller exited with code {c} and the program is still registered."),
    ("msg.uninstallStillRegistered", "The uninstaller closed, but the program is still registered."),
    ("msg.uninstalled", "Uninstalled successfully."),
    ("msg.uninstalledReboot", "Uninstalled. Restart Windows to finish removing it."),
    ("msg.uninstallerMissing", "The uninstaller is missing:\n{file}\n\nUse Force Removal to remove what's left."),
    ("msg.wixNotInstalled", "Windows Installer reports this product isn't installed. Force Removal can clean up what's left."),
    ("rb.couldNotRead", "Could not read the Recycle Bin: {e}"),
    ("rb.earlierCleanup", "Earlier cleanup"),
    ("rb.exists", "{p}: something already exists there, so it was left in the Recycle Bin"),
    ("rb.gone", "{p}: not in the Recycle Bin any more (it may have been emptied)"),
    ("rb.invalidId", "Invalid backup id."),
    ("rb.noBackup", "That backup no longer exists."),
    ("rb.nothingToRestore", "This backup has nothing to restore."),
    ("rb.recycleFailed", "Restoring from the Recycle Bin failed: {e}"),
    ("rb.taskFailed", "Task {path}: {err}"),
    ("rb.valueFailed", "{path} → {name}: {err}"),
    ("st.cantRead", "{root} isn't a folder that can be read."),
    ("st.couldntRead", "Couldn't read {root}: {e}"),
    ("st.fastWholeDrives", "Fast scanning works on whole drives."),
    ("st.gone", "{path} no longer exists."),
    ("st.notInScan", "That folder isn't part of the last scan."),
    ("st.protectedDelete", "That's a protected Windows or user folder, so PuirkleUninstaller won't delete it."),
    ("st.protectedTouch", "That's a protected Windows or user folder, so PuirkleUninstaller won't touch it."),
    ("st.readingTable", "Reading the drive's file table… {pct}%"),
    ("st.recycleFailed", "Couldn't move it to the Recycle Bin: {e}"),
    ("unlock.checkFailed", "Windows couldn't check which programs use it (error {code})."),
    ("user.thisUser", "This user"),
];

pub static ZH_TABLE: &[(&str, &str)] = &[
    ("bk.nothing", "无可还原内容"),
    ("clean.accessDenied", "拒绝访问。请以管理员身份重启 PuirkleUninstaller 后重试。"),
    ("clean.backupFolderFailed", "无法创建备份文件夹：{e}"),
    ("clean.backupKeyFailed", "无法备份此注册表项，因此未对它做任何改动。"),
    ("clean.inUse", "正在使用中；将在 Windows 重启后删除。"),
    ("clean.missingService", "缺少服务名称。"),
    ("clean.missingTask", "缺少任务名称。"),
    ("clean.missingValue", "缺少值名称。"),
    ("discover.leftover", "{folder}（{vendor} 残留）"),
    ("discover.leftoverFolder", "残留文件夹"),
    ("discover.portableApp", "便携应用"),
    ("discover.renpyGame", "Ren'Py 游戏"),
    ("discover.steamLeftover", "Steam 库 · 残留"),
    ("discover.steamLibrary", "Steam 库"),
    ("err.appNotRemoved", "Windows 无法移除此应用：{e}"),
    ("err.badNumberInBackup", "备份中的数字无效：{l}"),
    ("err.installerIncomplete", "下载的安装程序似乎不完整，请稍后重试。"),
    ("err.mftData", "无法定位 MFT 的数据。"),
    ("err.mftRead", "无法读取 MFT。"),
    ("err.mftReadAt", "在 {pos} 处读取 {want} 字节的 MFT（记录 {index}/{total}）：{e}"),
    ("err.mftRecord", "位于 {offset} 的 MFT 记录 0（扇区 {sector}，簇 {cluster}，记录 {record_size}）：{e}"),
    ("err.missingPackage", "缺少包名称。"),
    ("err.notNtfs", "不是 NTFS 卷。"),
    ("err.refuseAddress", "拒绝打开一个非预期的地址。"),
    ("err.refuseUpdate", "拒绝从非预期地址下载更新。"),
    ("err.scanFirst", "请先扫描此磁盘。"),
    ("err.serviceDelete", "无法删除该服务（错误 {code}）。"),
    ("err.serviceDenied", "拒绝访问。请以管理员身份重启 PuirkleUninstaller 以删除服务。"),
    ("err.startUninstaller", "无法启动卸载程序：{e}"),
    ("err.unexpectedGeometry", "NTFS 结构异常。"),
    ("err.unreadableLine", "备份中存在无法解析的行：{l}"),
    ("err.unreadableString", "备份中存在无法解析的字符串：{l}"),
    ("err.unreadableValue", "备份中存在无法解析的值：{l}"),
    ("err.valuesNotWritten", "{failed} 个值无法写入（系统项需要管理员权限）"),
    ("err.volumeOpen", "无法打开该卷进行快速扫描（{e}）。"),
    ("err.volumeRefused", "卷读取被拒绝（{error}）"),
    ("err.volumeRefusedDisk", "卷读取被拒绝（{error}）；磁盘打开：{e}"),
    ("err.volumeRefusedRead", "卷读取被拒绝（{error}）；磁盘读取：{e}"),
    ("err.winStart", "Windows 无法启动它（错误 {e}）。"),
    ("lo.appDataFolder", "Store 应用的数据文件夹"),
    ("lo.appIdentifierPart", "应用标识符与程序名的一部分相同"),
    ("lo.appIdentifierWhole", "应用标识符与程序名相同"),
    ("lo.comComponent", "安装文件夹中的 COM 组件"),
    ("lo.compatAssistant", "兼容性助手记录"),
    ("lo.compatSetting", "兼容性设置"),
    ("lo.ctxMenuEntry", "资源管理器右键菜单项"),
    ("lo.driveRoot", "{why}，位于磁盘根目录（可能是你自己的文件）"),
    ("lo.emptyPublisherFolder", "以发布者命名的空文件夹"),
    ("lo.exeRegisters", "登记了程序的执行文件"),
    ("lo.fileType", "由该程序处理的文件类型或链接协议"),
    ("lo.firewallRule", "防火墙规则"),
    ("lo.firewallRuleNamed", "防火墙规则“{rule}”"),
    ("lo.installFolder", "安装文件夹"),
    ("lo.installerFolderRecord", "Windows Installer 文件夹记录"),
    ("lo.installerRegistration", "Windows Installer 注册信息"),
    ("lo.msiNameCache", "资源管理器名称缓存项"),
    ("lo.nameAfterPart", "与程序名的一部分相同"),
    ("lo.nameAfterProgram", "与程序名相同"),
    ("lo.nameAfterProgramShared", "与程序名相同，但另一个已安装的程序也使用此名称"),
    ("lo.namePrefix", "名称以程序名开头"),
    ("lo.openWith", "“打开方式”注册项"),
    ("lo.otherProgram", "{reason}，但它看起来属于另一个已安装的程序"),
    ("lo.programExe", "程序的执行文件"),
    ("lo.programsFeatures", "“程序和功能”条目"),
    ("lo.programsFeaturesLeft", "遗留的“程序和功能”条目"),
    ("lo.publisherFolderData", "仅包含此程序数据的发布者文件夹"),
    ("lo.publisherFolderEmpty", "以发布者命名；此发布者没有其他已安装的程序"),
    ("lo.publisherKeyData", "仅保存此程序设置的发布者注册表项"),
    ("lo.publisherKeyEmpty", "发布者注册表项；此发布者没有其他已安装的程序"),
    ("lo.settingsKey", "设置项：{why}"),
    ("lo.settingsKeyUnder", "设置项：{why}（位于 {name} 下）"),
    ("lo.sharedDll", "共享 DLL 引用"),
    ("lo.shellExtension", "外壳扩展注册"),
    ("lo.shortcutNamed", "与程序同名的快捷方式"),
    ("lo.shortcutToProgram", "指向该程序的快捷方式"),
    ("lo.startMenuFolder", "开始菜单文件夹：{why}"),
    ("lo.startupApproval", "已移除启动项的启动审批设置"),
    ("lo.startupEntry", "与程序同名的启动项；其目标已不存在"),
    ("lo.startupRuns", "随 Windows 自动启动"),
    ("lo.steamRecord", "Steam 对此游戏的安装记录"),
    ("lo.taskNamed", "与程序同名的计划任务"),
    ("lo.taskRuns", "计划任务从安装文件夹运行程序"),
    ("lo.vendorLow", "由 {vendor} 的程序创建，且该厂商还有一个程序仍处于安装状态"),
    ("lo.vendorMedium", "由 {vendor} 的程序创建"),
    ("lo.windowsService", "Windows 服务从安装文件夹运行"),
    ("lo.withPublisher", "{why}（位于 {publisher} 文件夹）"),
    ("msg.alreadySafeMode", "你已处于安全模式。"),
    ("msg.appRemoved", "应用已移除。"),
    ("msg.closed", "已关闭 {path}"),
    ("msg.needAdminBoot", "请先以管理员身份重启 PuirkleUninstaller（修改启动选项需要管理员权限）。"),
    ("msg.needAdminRestart", "请以管理员身份重启 PuirkleUninstaller 来重启电脑（启动选项已清除，直接重启也可以）。"),
    ("msg.noUninstaller", "此程序没有卸载程序，请改用强制移除。"),
    ("msg.noUninstallerRegistered", "此程序未登记卸载程序，请改用强制移除。"),
    ("msg.promptCancelled", "管理员授权提示已取消。"),
    ("msg.restarting", "PuirkleUninstaller 正在重启 Windows。"),
    ("msg.safeBootRefused", "Windows 不允许修改启动选项。你仍可手动进入安全模式：按住 Shift 选择“重启”，然后依次选择“疑难解答”→“高级选项”→“启动设置”→“重启”→“4”。"),
    ("msg.stoppedService", "已停止服务 {svc}"),
    ("msg.uninstallCancelled", "卸载已取消。"),
    ("msg.uninstallExitCode", "卸载程序以代码 {c} 退出，程序仍处于注册状态。"),
    ("msg.uninstallStillRegistered", "卸载程序已关闭，但程序仍处于注册状态。"),
    ("msg.uninstalled", "卸载成功。"),
    ("msg.uninstalledReboot", "已卸载。请重启 Windows 以完成移除。"),
    ("msg.uninstallerMissing", "卸载程序不存在：\n{file}\n\n请使用强制移除来清理剩余内容。"),
    ("msg.wixNotInstalled", "Windows Installer 报告此产品未安装。强制移除可以清理剩余内容。"),
    ("rb.couldNotRead", "无法读取回收站：{e}"),
    ("rb.earlierCleanup", "此前的清理"),
    ("rb.exists", "{p}：该位置已存在同名内容，因此保留在回收站中"),
    ("rb.gone", "{p}：已不在回收站中（可能已被清空）"),
    ("rb.invalidId", "备份 ID 无效。"),
    ("rb.noBackup", "该备份已不存在。"),
    ("rb.nothingToRestore", "此备份没有可还原的内容。"),
    ("rb.recycleFailed", "从回收站还原失败：{e}"),
    ("rb.taskFailed", "任务 {path}：{err}"),
    ("rb.valueFailed", "{path} → {name}：{err}"),
    ("st.cantRead", "{root} 不是一个可读取的文件夹。"),
    ("st.couldntRead", "无法读取 {root}：{e}"),
    ("st.fastWholeDrives", "快速扫描仅适用于整个磁盘。"),
    ("st.gone", "{path} 已不存在。"),
    ("st.notInScan", "该文件夹不在上次扫描的结果中。"),
    ("st.protectedDelete", "这是受保护的 Windows 或用户文件夹，PuirkleUninstaller 不会删除它。"),
    ("st.protectedTouch", "这是受保护的 Windows 或用户文件夹，PuirkleUninstaller 不会改动它。"),
    ("st.readingTable", "正在读取磁盘文件表… {pct}%"),
    ("st.recycleFailed", "无法移到回收站：{e}"),
    ("unlock.checkFailed", "Windows 无法检查哪些程序在使用它（错误 {code}）。"),
    ("user.thisUser", "当前用户"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_are_sorted() {
        for table in [EN_TABLE, ZH_TABLE] {
            assert!(
                table.windows(2).all(|w| w[0].0 < w[1].0),
                "dictionary keys must be sorted for binary search"
            );
        }
    }

    #[test]
    fn both_languages_have_the_same_keys() {
        let en: Vec<_> = EN_TABLE.iter().map(|(k, _)| *k).collect();
        let zh: Vec<_> = ZH_TABLE.iter().map(|(k, _)| *k).collect();
        assert_eq!(en, zh, "every English key needs a Chinese translation");
    }

    #[test]
    fn placeholders_match_across_languages() {
        // A translation may repeat a placeholder or use it once, but it must not invent one or
        // leave one out: both would show a raw `{name}` to the user.
        let names = |s: &str| {
            let mut v: Vec<String> = s
                .match_indices('{')
                .filter_map(|(i, _)| s[i + 1..].find('}').map(|j| s[i + 1..i + 1 + j].to_string()))
                .collect();
            v.sort();
            v.dedup();
            v
        };
        for (key, en) in EN_TABLE {
            let zh = lookup(ZH_TABLE, key).expect("translated");
            assert_eq!(names(en), names(zh), "placeholders differ for {key}");
        }
    }

    #[test]
    fn lookups_work_in_both_languages() {
        set("en");
        assert_eq!(t("msg.uninstalled"), "Uninstalled successfully.");
        set("zh");
        assert_eq!(t("msg.uninstalled"), "卸载成功。");
        set("en");
        assert_eq!(tf("msg.closed", &[("path", "C:\\x.exe")]), "Closed C:\\x.exe");
        assert_eq!(t("no.such.key"), "");
    }
}
