param(
    [int]$Port = 8765,
    [switch]$OpenBrowser,
    [switch]$SelfTest,
    [switch]$ExportSnapshot
)

$ErrorActionPreference = 'Stop'

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    [Net.ServicePointManager]::DefaultConnectionLimit = 32
} catch {}

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$LibPath = Join-Path $RootDir 'server_lib.ps1'
$WebDir  = Join-Path $RootDir 'web'
$DataDir = Join-Path $RootDir 'data'
$CacheFile = Join-Path $DataDir 'market_cache.json'
$NewsCacheFile = Join-Path $DataDir 'news_cache.json'

try {
    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
} catch {}

. $LibPath

$usEasternTz = $null
try { $usEasternTz = [System.TimeZoneInfo]::FindSystemTimeZoneById('Eastern Standard Time') } catch {}

$SymbolSpecs = @(
    @{ Key = 'SOXL'; Yahoo = 'SOXL'; Stooq = 'soxl.us'; Name = 'Direxion Daily Semiconductor Bull 3X' },
    @{ Key = 'SOXX'; Yahoo = 'SOXX'; Stooq = 'soxx.us'; Name = 'iShares Semiconductor ETF' },
    @{ Key = 'SOX';  Yahoo = '^SOX'; Stooq = '^sox';    Name = 'PHLX Semiconductor Index' },
    @{ Key = 'VIX';  Yahoo = '^VIX'; Stooq = '^vix';    Name = 'CBOE Volatility Index' },
    @{ Key = 'TNX';  Yahoo = '^TNX'; Stooq = '10usy.b'; Name = 'US 10-Year Treasury Yield' },
    @{ Key = 'QQQ';  Yahoo = 'QQQ';  Stooq = 'qqq.us';  Name = 'Invesco QQQ Trust' }
)

$Shared = [hashtable]::Synchronized(@{
    RootDir = $RootDir
    WebDir = $WebDir
    WebRootFull = ([System.IO.Path]::GetFullPath($WebDir).TrimEnd('\') + '\')
    CacheFile = $CacheFile
    NewsCacheFile = $NewsCacheFile
    UserAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
    UsEasternTz = $usEasternTz
    SymbolSpecs = $SymbolSpecs
    StartedAtUtc = [DateTime]::UtcNow
    BoundPort = $Port
    LanUrls = @()
    FirewallRulePresent = $false
    MarketCache = [hashtable]::Synchronized(@{})
    IntradayCache = [hashtable]::Synchronized(@{})
    LiveQuoteFetchedAtUtc = [DateTime]::MinValue
    LiveQuoteJson = $null
    NewsFetchedAtUtc = [DateTime]::MinValue
    NewsJson = $null
    BinanceQuoteFetchedAtUtc = [DateTime]::MinValue
    BinanceQuoteData = $null
    BinanceBlockedUntilUtc = [DateTime]::MinValue
    BinanceBlockReason = ''
    FileLock = (New-Object object)
})

# Static PWA snapshot export mode (writes web/data/snapshot.json & news.json for GitHub/Cloudflare Pages)
if ($ExportSnapshot) {
    $webDataDir = Join-Path $WebDir 'data'
    if (-not (Test-Path $webDataDir)) { New-Item -ItemType Directory -Path $webDataDir -Force | Out-Null }
    Write-Host '[ExportSnapshot] 시세 및 뉴스 스냅샷 생성 중...' -ForegroundColor Cyan
    $mRes = Get-MarketDataPayload -Range '10y' -ForceRefresh $true -Shared $Shared
    [System.IO.File]::WriteAllText((Join-Path $webDataDir 'snapshot.json'), $mRes.Json, [System.Text.UTF8Encoding]::new($false))
    $nRes = Get-NewsPayload -ForceRefresh $true -Shared $Shared
    [System.IO.File]::WriteAllText((Join-Path $webDataDir 'news.json'), $nRes.Json, [System.Text.UTF8Encoding]::new($false))
    Write-Host "[ExportSnapshot] 완료: $webDataDir\snapshot.json, news.json" -ForegroundColor Green
    exit 0
}

# Start TcpListener on 0.0.0.0 so BOTH PC (127.0.0.1) and iPhone on same Wi-Fi (LAN IP) work!
$tcpListener = $null
$boundPort = $Port
for ($tryPort = $Port; $tryPort -lt ($Port + 10); $tryPort++) {
    try {
        $tl = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $tryPort)
        $tl.Start()
        $tcpListener = $tl
        $boundPort = $tryPort
        break
    } catch {
        try { $tl.Stop() } catch {}
    }
}

if ($null -eq $tcpListener) {
    Write-Error "로컬 포트($Port..$($Port+9))를 열 수 없습니다."
    exit 1
}

$lanIps = Get-LocalLanIPs
$fwOk = Test-FirewallRulePresent -Port $boundPort
$Shared.BoundPort = $boundPort
$Shared.LanUrls = @($lanIps | ForEach-Object { "http://${_}:${boundPort}/" })
$Shared.FirewallRulePresent = $fwOk

$localUrl = "http://127.0.0.1:${boundPort}/"
Write-Host ""
Write-Host "================================================================" -ForegroundColor DarkCyan
Write-Host "  [준비 완료] SOXL ETF 타이밍 분석기 서버 v2.0 (멀티스레드·병렬)" -ForegroundColor Green
Write-Host "  PC 접속 주소     : $localUrl" -ForegroundColor White
if ($lanIps.Count -gt 0) {
    foreach ($ip in $lanIps) {
        Write-Host "  아이폰 Wi-Fi 접속: http://${ip}:${boundPort}/" -ForegroundColor Yellow
    }
}
if ($fwOk) {
    Write-Host "  Windows 방화벽   : 허용됨 (같은 Wi-Fi에서 아이폰 접속 가능)" -ForegroundColor Green
} else {
    Write-Host "  Windows 방화벽   : 미허용 감지 -> 아이폰_방화벽_허용.bat 1회 실행 권장" -ForegroundColor DarkYellow
}
Write-Host "  * 기관 Wi-Fi / LTE 외부접속: 아이폰_외부접속_터널실행.bat 이용 (HTTPS PWA)" -ForegroundColor Gray
Write-Host "================================================================" -ForegroundColor DarkCyan
Write-Host ""

if ($SelfTest) {
    Write-Host "[SelfTest] OK (v2.0 Multi-Thread, Port=$boundPort, Firewall=$fwOk, LAN=$($lanIps -join ', '))." -ForegroundColor Cyan
    $tcpListener.Stop()
    exit 0
}

# Create RunspacePool for concurrent iOS Safari & desktop connections (never blocks!)
$iss = [System.Management.Automation.Runspaces.InitialSessionState]::CreateDefault()
$runspacePool = [System.Management.Automation.Runspaces.RunspaceFactory]::CreateRunspacePool(2, 14, $iss, $Host)
$runspacePool.Open()

$ClientHandlerScript = {
    param($Client, $Shared, $LibPath)
    try {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        } catch {}
        . $LibPath

        $Client.ReceiveTimeout = 3500
        $Client.SendTimeout = 15000
        $stream = $Client.GetStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::ASCII, $false, 2048, $true)
        $requestLine = $reader.ReadLine()
        if (-not $requestLine) { return }

        $acceptEncoding = ''
        while ($true) {
            $hline = $reader.ReadLine()
            if ($null -eq $hline -or $hline -eq '') { break }
            if ($hline -match '^Accept-Encoding\s*:\s*(.+)$') {
                $acceptEncoding = $Matches[1].ToLowerInvariant()
            }
        }
        $allowGzip = ($acceptEncoding -match 'gzip')

        $parts = $requestLine -split ' '
        $method = if ($parts.Count -ge 1) { $parts[0].ToUpperInvariant() } else { 'GET' }
        $rawTarget = if ($parts.Count -ge 2) { $parts[1] } else { '/' }
        $isHead = ($method -eq 'HEAD')

        if ($method -eq 'OPTIONS') {
            Write-HttpResponse -Stream $stream -StatusCode 204 -StatusText 'No Content' -ContentType 'text/plain' -BodyBytes ([byte[]]@())
            return
        }

        $pathOnly = $rawTarget
        $queryStr = ''
        $qIdx = $rawTarget.IndexOf('?')
        if ($qIdx -ge 0) {
            $pathOnly = $rawTarget.Substring(0, $qIdx)
            $queryStr = $rawTarget.Substring($qIdx + 1)
        }
        $queryMap = Parse-QueryString -Query $queryStr

        if ($pathOnly -eq '/api/health') {
            $health = [ordered]@{
                ok = $true
                server = 'SOXL-Timing-Analyzer-PS'
                serverVersion = '2.0'
                port = $Shared.BoundPort
                lanUrls = $Shared.LanUrls
                firewallRulePresent = $Shared.FirewallRulePresent
                uptimeSec = [int]([DateTime]::UtcNow - $Shared.StartedAtUtc).TotalSeconds
                time = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
                cacheExists = (Test-Path $Shared.CacheFile)
                liveQuoteSupported = $true
                intradaySupported = $true
                newsSupported = $true
                binanceHybridSupported = $true
            } | ConvertTo-Json -Depth 4 -Compress
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($health)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        if ($pathOnly -eq '/api/market-data') {
            $range = if ($queryMap.ContainsKey('range') -and $queryMap['range']) { $queryMap['range'] } else { '10y' }
            $refresh = ($queryMap['refresh'] -eq '1' -or $queryMap['refresh'] -eq 'true')
            $result = Get-MarketDataPayload -Range $range -ForceRefresh:$refresh -Shared $Shared
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($result.Json)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        if ($pathOnly -eq '/api/live-quote') {
            $force = ($queryMap['force'] -eq '1' -or $queryMap['force'] -eq 'true' -or $queryMap['refresh'] -eq '1')
            $result = Get-LiveQuotePayload -ForceRefresh:$force -Shared $Shared
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($result.Json)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        if ($pathOnly -eq '/api/binance-quote') {
            $force = ($queryMap['force'] -eq '1' -or $queryMap['force'] -eq 'true' -or $queryMap['refresh'] -eq '1')
            $bq = Get-BinanceSoxlQuote -ForceRefresh:$force -Shared $Shared
            $bJson = $bq | ConvertTo-Json -Depth 6 -Compress
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($bJson)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        if ($pathOnly -eq '/api/intraday') {
            $source = if ($queryMap.ContainsKey('source') -and $queryMap['source']) { $queryMap['source'].ToLowerInvariant() } else { 'yahoo' }
            $interval = if ($queryMap.ContainsKey('interval') -and $queryMap['interval']) { $queryMap['interval'] } else { '15m' }
            $range = if ($queryMap.ContainsKey('range') -and $queryMap['range']) { $queryMap['range'] } else { '60d' }
            $force = ($queryMap['force'] -eq '1' -or $queryMap['force'] -eq 'true' -or $queryMap['refresh'] -eq '1')
            if ($source -eq 'binance') {
                $result = Get-BinanceIntradayPayload -Interval $interval -Limit 1000 -ForceRefresh:$force -Shared $Shared
            } else {
                $result = Get-IntradayPayload -Interval $interval -Range $range -ForceRefresh:$force -Shared $Shared
            }
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($result.Json)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        if ($pathOnly -eq '/api/news') {
            $force = ($queryMap['force'] -eq '1' -or $queryMap['force'] -eq 'true' -or $queryMap['refresh'] -eq '1')
            $result = Get-NewsPayload -ForceRefresh:$force -Shared $Shared
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType 'application/json; charset=utf-8' -BodyBytes ([System.Text.Encoding]::UTF8.GetBytes($result.Json)) -AllowGzip:$allowGzip -HeadOnly:$isHead
            return
        }

        # Serve static files (with strict directory-boundary path traversal guard)
        if ($pathOnly -eq '/' -or $pathOnly -eq '') { $pathOnly = '/index.html' }
        if ($pathOnly -eq '/apple-touch-icon.png' -or $pathOnly -eq '/favicon.ico') { $pathOnly = '/icon.svg' }

        $decodedPath = [System.Uri]::UnescapeDataString($pathOnly)
        $safeRel = $decodedPath.TrimStart('/').Replace('/', [System.IO.Path]::DirectorySeparatorChar)
        $fullPath = [System.IO.Path]::GetFullPath((Join-Path $Shared.WebDir $safeRel))

        if (-not $fullPath.StartsWith($Shared.WebRootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
            $b = [System.Text.Encoding]::UTF8.GetBytes('{"error":"Forbidden"}')
            Write-HttpResponse -Stream $stream -StatusCode 403 -StatusText 'Forbidden' -ContentType 'application/json; charset=utf-8' -BodyBytes $b -HeadOnly:$isHead
        } elseif (Test-Path $fullPath -PathType Leaf) {
            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            $mime = Get-MimeType -Path $fullPath
            Write-HttpResponse -Stream $stream -StatusCode 200 -StatusText 'OK' -ContentType $mime -BodyBytes $bytes -AllowGzip:$allowGzip -HeadOnly:$isHead
        } else {
            $b = [System.Text.Encoding]::UTF8.GetBytes('{"error":"Not Found"}')
            Write-HttpResponse -Stream $stream -StatusCode 404 -StatusText 'Not Found' -ContentType 'application/json; charset=utf-8' -BodyBytes $b -HeadOnly:$isHead
        }
    } catch {
        try {
            $errBytes = [System.Text.Encoding]::UTF8.GetBytes(([ordered]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress))
            Write-HttpResponse -Stream $Client.GetStream() -StatusCode 500 -StatusText 'Internal Server Error' -ContentType 'application/json; charset=utf-8' -BodyBytes $errBytes
        } catch {}
    } finally {
        try { $Client.Close() } catch {}
    }
}

$activeJobs = New-Object System.Collections.Generic.List[object]

# Background cache warm-up so iPhone Safari gets instant <50ms responses on first load!
try {
    $warmPs = [PowerShell]::Create()
    $warmPs.RunspacePool = $runspacePool
    $null = $warmPs.AddScript({
        param($Shared, $LibPath)
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            . $LibPath
            $null = Get-MarketDataPayload -Range '10y' -ForceRefresh $false -Shared $Shared
            $null = Get-NewsPayload -ForceRefresh $false -Shared $Shared
        } catch {}
    }).AddArgument($Shared).AddArgument($LibPath)
    $warmHandle = $warmPs.BeginInvoke()
    $activeJobs.Add(@{ Ps = $warmPs; Handle = $warmHandle })
} catch {}

if ($OpenBrowser) {
    try { Start-Process $localUrl } catch {}
}

try {
    while ($true) {
        # Accept all waiting sockets immediately and hand off to worker threads
        while ($tcpListener.Pending()) {
            $client = $tcpListener.AcceptTcpClient()
            $ps = [PowerShell]::Create()
            $ps.RunspacePool = $runspacePool
            $null = $ps.AddScript($ClientHandlerScript).AddArgument($client).AddArgument($Shared).AddArgument($LibPath)
            $handle = $ps.BeginInvoke()
            $activeJobs.Add(@{ Ps = $ps; Handle = $handle })
        }

        # Reap completed worker tasks to keep memory clean
        for ($i = $activeJobs.Count - 1; $i -ge 0; $i--) {
            $job = $activeJobs[$i]
            if ($job.Handle.IsCompleted) {
                try { $null = $job.Ps.EndInvoke($job.Handle) } catch {}
                try { $job.Ps.Dispose() } catch {}
                $activeJobs.RemoveAt($i)
            }
        }

        Start-Sleep -Milliseconds 20
    }
} finally {
    if ($tcpListener) { try { $tcpListener.Stop() } catch {} }
    foreach ($job in $activeJobs) {
        try { $job.Ps.Stop(); $job.Ps.Dispose() } catch {}
    }
    if ($runspacePool) {
        try { $runspacePool.Close(); $runspacePool.Dispose() } catch {}
    }
}
