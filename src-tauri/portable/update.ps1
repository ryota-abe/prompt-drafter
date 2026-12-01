<#
.SYNOPSIS
  ポータブル版のプロンプト下書きツールを、GitHub Actions の最新の成果物に更新する。

.DESCRIPTION
  main ブランチの CI が作った成果物 prompt-drafter-portable を取ってきて、
  このスクリプトがあるフォルダーの prompt-drafter.exe などを置き換える。
  data フォルダー（断片やリポジトリのクローン）と portable.txt には触らない。

  リポジトリが非公開なので、成果物の取得には GitHub のトークンが要る。次の順に探す。
    1. -Token 引数
    2. 環境変数 PROMPT_DRAFTER_TOKEN、GITHUB_TOKEN、GH_TOKEN
    3. GitHub CLI（gh auth login 済みなら gh auth token）
  トークンを自分で作るなら、fine-grained personal access token で
  このリポジトリだけに「Actions: Read-only」を付ければよい。

.PARAMETER Branch
  どのブランチの成果物を使うか。既定は main。

.PARAMETER Force
  手元と同じ版でも入れ直す。

.PARAMETER Yes
  起動中のツールを終了してよいか聞かずに終了する。

.EXAMPLE
  .\update.ps1
#>
[CmdletBinding()]
param(
    [string]$Branch = 'main',
    [string]$Token,
    [switch]$Force,
    [switch]$Yes,
    [switch]$Pause
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Windows PowerShell 5.1 は進捗表示があるとダウンロードが極端に遅い

$Repo = 'ryota-abe/prompt-drafter'
$ArtifactName = 'prompt-drafter-portable'
$ExeName = 'prompt-drafter.exe'
$ProcessName = 'prompt-drafter'
# 成果物から置き換えるファイル。portable.txt は利用者が消している（インストール版の場所を使う）ことがあるので、
# 手元にないときだけ置く。
$ReplaceFiles = @($ExeName, 'version.txt', 'update.ps1', 'update.cmd')

$Root = $PSScriptRoot
$ExePath = Join-Path $Root $ExeName

function Read-Version([string]$path) {
    $v = @{}
    if (Test-Path -LiteralPath $path) {
        foreach ($line in Get-Content -LiteralPath $path -Encoding UTF8) {
            if ($line -match '^\s*([^=]+?)\s*=\s*(.*?)\s*$') { $v[$Matches[1]] = $Matches[2] }
        }
    }
    return $v
}

function Get-GitHubToken {
    if ($Token) { return $Token }
    foreach ($name in 'PROMPT_DRAFTER_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN') {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($value) { return $value }
    }
    if (Get-Command gh -ErrorAction SilentlyContinue) {
        $value = (& gh auth token 2>$null | Out-String).Trim()
        if ($LASTEXITCODE -eq 0 -and $value) { return $value }
    }
    throw @"
GitHub のトークンが見つかりません。次のどれかを用意してください。
  - GitHub CLI で gh auth login しておく
  - 環境変数 PROMPT_DRAFTER_TOKEN にトークンを入れる
    （fine-grained token で $Repo に「Actions: Read-only」を付けたもの）
  - .\update.ps1 -Token <トークン> で渡す
"@
}

function Invoke-GitHubApi([string]$path, [string]$token) {
    $headers = @{
        Authorization          = "Bearer $token"
        Accept                 = 'application/vnd.github+json'
        'X-GitHub-Api-Version' = '2022-11-28'
        'User-Agent'           = 'prompt-drafter-updater'
    }
    try {
        return Invoke-RestMethod -Uri "https://api.github.com/$path" -Headers $headers
    } catch {
        $status = $null
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        if ($status -eq 401) { throw 'GitHub のトークンが無効です（401）。期限切れでないか確認してください。' }
        if ($status -eq 403 -or $status -eq 404) {
            throw "GitHub に $Repo の Actions を読む権限がありません（$status）。トークンの権限を確認してください。"
        }
        throw
    }
}

# 成果物の ZIP の URL は Azure の署名付き URL へのリダイレクトになる。Windows PowerShell 5.1 の
# Invoke-WebRequest はリダイレクト先にも Authorization を付けてしまい失敗するので、リダイレクトは自分で追う。
function Save-Artifact([string]$url, [string]$token, [string]$outFile) {
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object System.Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $false
    $client = New-Object System.Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromMinutes(10)
    $res = $null
    try {
        $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Get, $url)
        $req.Headers.Authorization = New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)
        $req.Headers.UserAgent.ParseAdd('prompt-drafter-updater')
        $req.Headers.Accept.ParseAdd('application/vnd.github+json')
        $res = $client.SendAsync($req).GetAwaiter().GetResult()
        $code = [int]$res.StatusCode
        if ($code -ge 300 -and $code -lt 400 -and $res.Headers.Location) {
            # リダイレクト先は署名付き URL なので、トークンを付けずに取りに行く
            $location = $res.Headers.Location.AbsoluteUri
            $res.Dispose()
            $res = $client.GetAsync($location).GetAwaiter().GetResult()
        }
        if (-not $res.IsSuccessStatusCode) {
            throw "成果物をダウンロードできませんでした（HTTP $([int]$res.StatusCode)）。"
        }
        $bytes = $res.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
        [System.IO.File]::WriteAllBytes($outFile, $bytes)
    } finally {
        if ($res) { $res.Dispose() }
        $client.Dispose()
    }
}

function Stop-RunningApp {
    $procs = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and ([System.IO.Path]::GetFullPath($_.Path) -eq [System.IO.Path]::GetFullPath($ExePath)) })
    if ($procs.Count -eq 0) { return $false }
    if (-not $Yes) {
        $answer = Read-Host 'プロンプト下書きツールが起動しています。終了して更新しますか？ [Y/n]'
        if ($answer -and $answer -notmatch '^[yY]') { throw '更新をやめました。' }
    }
    foreach ($p in $procs) {
        $p | Stop-Process -Force
        [void]$p.WaitForExit(15000)
    }
    return $true
}

function Copy-WithRetry([string]$from, [string]$to) {
    for ($i = 0; ; $i++) {
        try {
            Copy-Item -LiteralPath $from -Destination $to -Force
            return
        } catch {
            if ($i -ge 10) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

function Main {
    if (-not (Test-Path -LiteralPath (Join-Path $Root 'portable.txt')) -and
        -not (Test-Path -LiteralPath (Join-Path $Root 'data'))) {
        Write-Warning 'このフォルダーには portable.txt も data フォルダーもありません。ポータブル版のフォルダーで実行しているか確認してください。'
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $token = Get-GitHubToken

    Write-Host "最新の成果物を探しています（$Repo、$Branch ブランチ）…"
    $list = Invoke-GitHubApi "repos/$Repo/actions/artifacts?name=$ArtifactName&per_page=100" $token
    $artifact = $list.artifacts |
        Where-Object { -not $_.expired -and $_.workflow_run.head_branch -eq $Branch } |
        Sort-Object { [DateTime]$_.created_at } -Descending |
        Select-Object -First 1
    if (-not $artifact) { throw "$Branch ブランチの成果物 $ArtifactName が見つかりません（期限切れの可能性があります）。" }

    $remoteSha = $artifact.workflow_run.head_sha
    $local = Read-Version (Join-Path $Root 'version.txt')
    $localSha = $local['commit']
    $short = { param($s) if ($s) { $s.Substring(0, [Math]::Min(7, $s.Length)) } else { '不明' } }
    Write-Host ("  手元: {0}{1}" -f (& $short $localSha), $(if ($local['built']) { "（$($local['built'])）" } else { '' }))
    Write-Host ("  最新: {0}（{1}）" -f (& $short $remoteSha), ([DateTime]$artifact.created_at).ToLocalTime().ToString('yyyy-MM-dd HH:mm'))

    if ($localSha -and $localSha -eq $remoteSha -and -not $Force) {
        Write-Host '最新の版です。更新は不要です。'
        return
    }

    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("prompt-drafter-update-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $work | Out-Null
    try {
        Write-Host 'ダウンロードしています…'
        $outer = Join-Path $work 'artifact.zip'
        Save-Artifact $artifact.archive_download_url $token $outer

        # 成果物は ZIP の中にさらに prompt-drafter-portable.zip が入っている
        $outerDir = Join-Path $work 'outer'
        Expand-Archive -LiteralPath $outer -DestinationPath $outerDir
        $inner = Get-ChildItem -LiteralPath $outerDir -Filter '*.zip' -Recurse | Select-Object -First 1
        $extracted = Join-Path $work 'extracted'
        if ($inner) {
            Expand-Archive -LiteralPath $inner.FullName -DestinationPath $extracted
        } else {
            $extracted = $outerDir
        }
        $newExe = Get-ChildItem -LiteralPath $extracted -Filter $ExeName -Recurse | Select-Object -First 1
        if (-not $newExe) { throw "成果物の中に $ExeName が見つかりません。" }
        $src = $newExe.DirectoryName

        $wasRunning = Stop-RunningApp

        # 1 つ前の exe を残しておく（新しい版で困ったら戻せるように）
        if (Test-Path -LiteralPath $ExePath) {
            Copy-WithRetry $ExePath (Join-Path $Root "$ExeName.old")
        }
        foreach ($name in $ReplaceFiles) {
            $from = Join-Path $src $name
            if (-not (Test-Path -LiteralPath $from)) { continue }
            $to = Join-Path $Root $name
            # 実行中の update.cmd は cmd.exe が少しずつ読むので、中身が同じなら書き換えない
            if ((Test-Path -LiteralPath $to) -and
                (Get-FileHash -LiteralPath $from).Hash -eq (Get-FileHash -LiteralPath $to).Hash) { continue }
            Copy-WithRetry $from $to
        }
        $marker = Join-Path $Root 'portable.txt'
        if (-not (Test-Path -LiteralPath $marker) -and -not (Test-Path -LiteralPath (Join-Path $Root 'data'))) {
            $fromMarker = Join-Path $src 'portable.txt'
            if (Test-Path -LiteralPath $fromMarker) { Copy-WithRetry $fromMarker $marker }
        }

        Write-Host ("{0} に更新しました。" -f (& $short $remoteSha)) -ForegroundColor Green
        if ($wasRunning) {
            Start-Process -FilePath $ExePath -WorkingDirectory $Root
            Write-Host 'ツールを起動し直しました。'
        }
    } finally {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$exitCode = 0
try {
    Main
} catch {
    Write-Host "エラー: $($_.Exception.Message)" -ForegroundColor Red
    $exitCode = 1
}
if ($Pause) {
    Write-Host ''
    Read-Host 'Enter キーで閉じます' | Out-Null
}
exit $exitCode
