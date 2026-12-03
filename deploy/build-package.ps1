# 打一个可以直接 scp 上服务器的安装包：D:\MD\colamd-deploy.tar.gz
#
# 用法：powershell -File D:\MD\ColaMD\deploy\build-package.ps1
#
# 排除本机依赖、本机数据目录和构建产物；服务器上由 deploy_manual.sh 负责 npm ci + 构建。

param(
  [string]$SourceDir = "D:\MD\ColaMD",
  [string]$Output = "D:\MD\colamd-deploy.tar.gz"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $SourceDir)) { throw "找不到源码目录：$SourceDir" }
if (Test-Path -LiteralPath $Output) { Remove-Item -LiteralPath $Output -Force }

$parent = Split-Path -Parent $SourceDir
$leaf = Split-Path -Leaf $SourceDir

& tar -czf $Output `
  --exclude "$leaf/node_modules" `
  --exclude "$leaf/.colamd*" `
  --exclude "$leaf/dist-webapp" `
  --exclude "$leaf/dist-server" `
  --exclude "$leaf/dist-web*" `
  --exclude "$leaf/dist" `
  --exclude "$leaf/.git" `
  -C $parent $leaf

if (-not (Test-Path -LiteralPath $Output)) { throw "打包失败：$Output 不存在" }

$size = (Get-Item -LiteralPath $Output).Length / 1MB
$count = (& tar -tzf $Output | Measure-Object -Line).Lines
Write-Host ("已生成 {0}（{1:N1} MB，{2} 个条目）" -f $Output, $size, $count)
