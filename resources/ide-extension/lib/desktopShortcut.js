// @ts-check
'use strict';

/**
 * 桌面客户端快捷方式管理（仅 Windows .lnk，经 PowerShell WScript.Shell 读写）。
 * 作用：给「指向本机桌面客户端」的快捷方式追加 --remote-debugging-port=0，使用户直接点快捷方式也能被翻译守护附加；
 * 桌面上没有客户端快捷方式时可按需生成一个。所有写入由调用方在用户确认后触发，并可恢复。
 * 只处理 TargetPath 精确等于桌面客户端 Antigravity.exe 的快捷方式，IDE、CLI 与其它程序的快捷方式一律不碰。
 */

const path = require('path');
const { execFile } = require('child_process');

const DEBUG_FLAG = '--remote-debugging-port=0';
/** PowerShell 前置：出错即停；强制 UTF-8 输出，避免中文用户名路径被控制台代码页弄乱 */
const PS_PRELUDE = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false;`;

/** @param {string} s */
const psq = (s) => `'${String(s).replace(/'/g, `''`)}'`;

/** 路径归一化（Windows 语义，大小写不敏感，去尾部分隔符）；空串返回空串 */
function norm(p) {
  const s = String(p || '');
  return s ? path.win32.resolve(s).toLowerCase() : '';
}

/** 是否已带调试端口参数（任意端口值都算，不重复追加） */
function hasDebugArg(args) {
  return /(^| )--remote-debugging-port(=| |$)/.test(String(args || ''));
}

/** 追加调试端口参数；已带任意调试端口参数时原样返回 */
function addFlag(args) {
  const a = String(args || '').trim();
  return hasDebugArg(a) ? a : (a ? a + ' ' + DEBUG_FLAG : DEBUG_FLAG);
}

/** 只移除本插件追加的精确参数（--remote-debugging-port=0），用户自己写的其它调试端口参数不动 */
function stripFlag(args) {
  return String(args || '').replace(/(^| +)--remote-debugging-port=0(?= |$)/g, '').trim();
}

/** 默认 PowerShell 执行器：无窗口、不经 shell、带超时 */
function runPsDefault(script) {
  return new Promise((resolve) => {
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
      { windowsHide: true, timeout: 30000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => resolve({ ok: !err, output: String(stdout || '') + String(stderr || '') }));
  });
}

/** 扫描脚本：桌面（用户 + 公共）与开始菜单（用户 + 公共）下全部 .lnk 的路径、目标与参数（只读） */
function scanScript() {
  return PS_PRELUDE + [
    `$ws=New-Object -ComObject WScript.Shell`,
    `$desk=@(@([Environment]::GetFolderPath('Desktop'),[Environment]::GetFolderPath('CommonDesktopDirectory'))|Where-Object{$_})`,
    `$dirs=@(@($desk)+@([Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('CommonPrograms'))|Where-Object{$_})`,
    `$items=@()`,
    `foreach($d in $dirs){if(Test-Path -LiteralPath $d){Get-ChildItem -LiteralPath $d -Filter *.lnk -Recurse -File -ErrorAction SilentlyContinue|ForEach-Object{try{$s=$ws.CreateShortcut($_.FullName);$items+=[pscustomobject]@{path=$_.FullName;target=$s.TargetPath;args=$s.Arguments}}catch{}}}}`,
    `[pscustomobject]@{desktopDirs=@($desk);items=@($items)}|ConvertTo-Json -Depth 4 -Compress`,
  ].join(';');
}

/** 写参数脚本：目标仍精确等于 clientExe 才写，返回实际更新的路径数组 */
function setArgsScript(changes, clientExe) {
  const rows = changes.map((c) => `[pscustomobject]@{p=${psq(c.path)};a=${psq(c.args)}}`).join(',');
  return PS_PRELUDE + [
    `$ws=New-Object -ComObject WScript.Shell`,
    `$exe=${psq(clientExe)}`,
    `$res=@()`,
    `foreach($c in @(${rows})){try{$s=$ws.CreateShortcut($c.p);if($s.TargetPath -ieq $exe){$s.Arguments=$c.a;$s.Save();$res+=$c.p}}catch{}}`,
    `ConvertTo-Json -InputObject @($res) -Compress`,
  ].join(';');
}

/** 创建桌面快捷方式脚本：目标位置已存在同名文件则不创建，返回创建的路径（未创建返回空串） */
function createScript(clientDir, clientExe, args) {
  return PS_PRELUDE + [
    `$lnk=Join-Path ([Environment]::GetFolderPath('Desktop')) 'Antigravity.lnk'`,
    `if(Test-Path -LiteralPath $lnk){Write-Output '""';exit 0}`,
    `$ws=New-Object -ComObject WScript.Shell`,
    `$s=$ws.CreateShortcut($lnk)`,
    `$s.TargetPath=${psq(clientExe)}`,
    `$s.WorkingDirectory=${psq(clientDir)}`,
    `$s.Arguments=${psq(args)}`,
    `$s.IconLocation=${psq(clientExe + ',0')}`,
    `$s.Description='Antigravity'`,
    `$s.Save()`,
    `ConvertTo-Json -InputObject $lnk`,
  ].join(';');
}

/** 从输出中截取首个 open 到最后一个 close 之间的 JSON；失败返回 undefined */
function parseJsonSlice(text, open, close) {
  const s = String(text || '');
  const a = s.indexOf(open);
  const b = s.lastIndexOf(close);
  if (a < 0 || b <= a) return undefined;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return undefined;
  }
}

const toArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const tailOf = (r) => String((r && r.output) || '').slice(-300);

/**
 * 扫描桌面与开始菜单里指向 clientExe 的快捷方式（只读）。
 * @param {string} clientExe
 * @param {(script: string) => Promise<{ ok: boolean, output: string }>} [runPs]
 */
async function scanShortcuts(clientExe, runPs) {
  const r = await (runPs || runPsDefault)(scanScript());
  const j = r.ok ? parseJsonSlice(r.output, '{', '}') : undefined;
  if (!j || typeof j !== 'object') return { ok: false, reason: 'scanFailed', error: tailOf(r) };
  const desktopDirs = toArr(j.desktopDirs).map(String);
  const exe = norm(clientExe);
  const items = toArr(j.items)
    .filter((i) => i && i.path && norm(i.target) === exe)
    .map((i) => {
      const dir = path.win32.dirname(norm(i.path));
      return {
        path: String(i.path),
        args: String(i.args || ''),
        hasFlag: hasDebugArg(i.args),
        onDesktop: desktopDirs.some((d) => norm(d) === dir),
      };
    });
  return { ok: true, desktopDirs, items };
}

/**
 * 批量写快捷方式参数。
 * @param {{ path: string, args: string }[]} changes
 * @param {string} clientExe
 * @param {(script: string) => Promise<{ ok: boolean, output: string }>} [runPs]
 */
async function setShortcutArgs(changes, clientExe, runPs) {
  if (!changes || changes.length === 0) return { ok: true, updated: [] };
  const r = await (runPs || runPsDefault)(setArgsScript(changes, clientExe));
  const arr = r.ok ? parseJsonSlice(r.output, '[', ']') : undefined;
  if (!Array.isArray(arr)) return { ok: false, reason: 'writeFailed', error: tailOf(r) };
  return { ok: true, updated: arr.map(String) };
}

/**
 * 在用户桌面生成客户端快捷方式（同名文件已存在时不覆盖，返回 path 为空串）。
 * @param {string} clientDir
 * @param {string} clientExe
 * @param {string} args
 * @param {(script: string) => Promise<{ ok: boolean, output: string }>} [runPs]
 */
async function createDesktopShortcut(clientDir, clientExe, args, runPs) {
  const r = await (runPs || runPsDefault)(createScript(clientDir, clientExe, args));
  const v = r.ok ? parseJsonSlice(r.output, '"', '"') : undefined;
  if (typeof v !== 'string') return { ok: false, reason: 'createFailed', error: tailOf(r) };
  return { ok: true, path: v };
}

module.exports = {
  DEBUG_FLAG,
  psq,
  norm,
  hasDebugArg,
  addFlag,
  stripFlag,
  runPsDefault,
  scanScript,
  scanShortcuts,
  setShortcutArgs,
  createDesktopShortcut,
};
