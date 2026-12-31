# 构建前运行：从微软官方 NuGet 取 WebView2Loader.dll (x64)，
# 生成 webview2_loader_bytes.h 嵌入 exe，保持单文件分发。
# 用法: powershell -ExecutionPolicy Bypass -File fetch_webview2_loader.ps1
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$version = "1.0.2903.40"
$dir = $PSScriptRoot
$tmp = Join-Path $env:TEMP "webview2-sdk-$version"
$nupkg = Join-Path $tmp "pkg.zip"
New-Item -ItemType Directory -Force $tmp | Out-Null
Invoke-WebRequest -UseBasicParsing "https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2/$version" -OutFile $nupkg
Expand-Archive -Force $nupkg (Join-Path $tmp "pkg")
$dll = Join-Path $tmp "pkg\build\native\x64\WebView2Loader.dll"
if (-not (Test-Path $dll)) { throw "包里没找到 x64 WebView2Loader.dll" }
$bytes = [System.IO.File]::ReadAllBytes($dll)
$sb = [System.Text.StringBuilder]::new()
[void]$sb.AppendLine("// 由 fetch_webview2_loader.ps1 生成，勿手改、勿进 git。")
[void]$sb.AppendLine("static const unsigned char kWebView2LoaderDll[] = {")
for ($i = 0; $i -lt $bytes.Length; $i += 16) {
    $chunk = $bytes[$i..([Math]::Min($i + 15, $bytes.Length - 1))]
    [void]$sb.AppendLine("  " + (($chunk | ForEach-Object { "0x{0:X2}" -f $_ }) -join ",") + ",")
}
[void]$sb.AppendLine("};")
[System.IO.File]::WriteAllText((Join-Path $dir "webview2_loader_bytes.h"), $sb.ToString())
Write-Host "已生成 webview2_loader_bytes.h（loader $($bytes.Length) 字节），再用 zig 构建 exe。"
