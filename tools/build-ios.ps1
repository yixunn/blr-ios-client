param(
    [string]$RemoteUrl = '',
    [switch]$Init,
    [switch]$Signed
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$builder = Join-Path $PSScriptRoot 'builder.exe'

if (-not (Test-Path $builder)) {
    throw "未找到 builder.exe: $builder"
}

Push-Location $projectRoot
try {
    Write-Host "== Builder 状态 =="
    & $builder auth status

    if (-not (Test-Path (Join-Path $projectRoot '.git'))) {
        Write-Host "== 初始化本地 Git 仓库 =="
        git init
    }

    if ($RemoteUrl -ne '') {
        $current = git remote get-url origin 2>$null
        if ($LASTEXITCODE -ne 0) {
            git remote add origin $RemoteUrl
        } else {
            git remote set-url origin $RemoteUrl
        }
    }

    $needInit = $Init -or (-not (Test-Path (Join-Path $projectRoot 'builder.json')))
    if ($needInit) {
        Write-Host "== 初始化 iOS 工作流 =="
        & $builder init --ios-path . --scheme BLRiOSClient --set-default
        if ($LASTEXITCODE -ne 0) { throw "builder init 失败，退出码 $LASTEXITCODE" }
    }

    Write-Host "== 构建 IPA =="
    if ($Signed) {
        & $builder ios build --output (Join-Path $projectRoot 'dist')
    } else {
        & $builder ios build --unsigned --output (Join-Path $projectRoot 'dist')
    }
    if ($LASTEXITCODE -ne 0) { throw "builder ios build 失败，退出码 $LASTEXITCODE" }

    Write-Host "== 产物 =="
    Get-ChildItem (Join-Path $projectRoot 'dist') -Filter *.ipa -ErrorAction SilentlyContinue | ForEach-Object {
        Write-Host $_.FullName
    }
} finally {
    Pop-Location
}
