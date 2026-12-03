# 从本机把明应开物源码传到云主机，然后一键安装。
#
# 用法（在本机 PowerShell 里）：
#   powershell -File D:\MD\ColaMD\deploy\upload-from-windows.ps1 -HostAddr 43.142.77.38 -User ubuntu
#
# 只做两件事：打包（排除依赖/数据/构建产物）→ scp 上去 → 服务器上执行 deploy/deploy.sh。
# 服务器上的用户、env、systemd、健康检查都由 deploy.sh 负责，不在这里重复。

param(
  [Parameter(Mandatory = $true)][string]$HostAddr,
  [string]$User = "ubuntu",
  [string]$AppDir = "/opt/colamd",
  [switch]$SkipInstall
)

$ErrorActionPreference = "Stop"
$src = "D:\MD\ColaMD"
$zip = Join-Path $env:TEMP "colamd-src.tgz"
$target = "$User@$HostAddr"

if (-not (Test-Path -LiteralPath $src)) { throw "找不到源码目录：$src" }

Write-Host "[1/4] 准备服务器目录 $AppDir"
ssh $target "sudo mkdir -p $AppDir && sudo chown -R `$(id -un):`$(id -gn) $AppDir"

Write-Host "[2/4] 打包（排除 node_modules / 数据 / 构建产物）"
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
# 用 Windows 自带的 tar，排除本机依赖和本机数据，免得盖到服务器上。
& tar -czf $zip `
  --exclude "ColaMD/node_modules" `
  --exclude "ColaMD/.colamd-data*" `
  --exclude "ColaMD/dist-webapp" `
  --exclude "ColaMD/dist-server" `
  --exclude "ColaMD/dist-web*" `
  --exclude "ColaMD/dist" `
  --exclude "ColaMD/.git" `
  -C "D:\MD" "ColaMD"
if (-not (Test-Path -LiteralPath $zip)) { throw "打包失败：$zip 不存在" }
Write-Host ("      包大小 {0:N1} MB" -f ((Get-Item -LiteralPath $zip).Length / 1MB))

Write-Host "[3/4] 上传并解包"
scp $zip "${target}:/tmp/colamd-src.tgz"
ssh $target "cd $AppDir && tar xzf /tmp/colamd-src.tgz --strip-components=1 && rm -f /tmp/colamd-src.tgz && ls -d $AppDir/deploy"

if ($SkipInstall) {
  Write-Host "[4/4] 已跳过安装。到服务器上执行：sudo bash $AppDir/deploy/deploy.sh"
  exit 0
}

Write-Host "[4/4] 在服务器上安装（建用户 → 写 env → npm ci → build → systemd → 健康检查）"
ssh $target "sudo bash $AppDir/deploy/deploy.sh"
