# SOXL ETF Timing Analyzer - Shared Thread-Safe Core Library (v2.0)
# Dot-sourced by both main server.ps1 and RunspacePool worker threads.

function Get-LocalLanIPs {
    $ips = New-Object System.Collections.Generic.List[string]
    try {
        $ifaces = [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()
        foreach ($ni in $ifaces) {
            if ($ni.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            if ($ni.NetworkInterfaceType -eq [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback) { continue }
            $desc = $ni.Description.ToLowerInvariant()
            if ($desc -match 'virtual|vmware|vbox|hyper-v|wsl|loopback|teredo|pseudo|bluetooth|npcap') { continue }
            $props = $ni.GetIPProperties()
            foreach ($ua in $props.UnicastAddresses) {
                if ($ua.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork) {
                    $ip = $ua.Address.ToString()
                    if (-not $ip.StartsWith('169.254.') -and -not $ip.StartsWith('127.')) {
                        if (-not $ips.Contains($ip)) { $ips.Add($ip) }
                    }
                }
            }
        }
    } catch {}
    return @($ips)
}

function Test-FirewallRulePresent([int]$Port = 8765) {
    try {
        $rules = Get-NetFirewallRule -DisplayName 'SOXL Timing Analyzer*' -ErrorAction SilentlyContinue
        if ($rules) {
            foreach ($r in $rules) {
                if ($r.Enabled -eq 'True' -and $r.Direction -eq 'Inbound' -and $r.Action -eq 'Allow') {
                    return $true
                }
            }
        }
    } catch {}
    try {
        $out = & netsh advfirewall firewall show rule name="SOXL Timing Analyzer (TCP $Port)" 2>$null
        if ($out -and ($out -join "`n") -match 'Enabled:\s*Yes|사용:\s*예') {
            return $true
        }
    } catch {}
    return $false
}

function Get-MimeType([string]$Path) {
    switch ([System.IO.Path]::GetExtension($Path).ToLowerInvariant()) {
        '.html'        { return 'text/html; charset=utf-8' }
        '.htm'         { return 'text/html; charset=utf-8' }
        '.css'         { return 'text/css; charset=utf-8' }
        '.js'          { return 'application/javascript; charset=utf-8' }
        '.json'        { return 'application/json; charset=utf-8' }
        '.svg'         { return 'image/svg+xml' }
        '.png'         { return 'image/png' }
        '.ico'         { return 'image/x-icon' }
        '.webmanifest' { return 'application/manifest+json; charset=utf-8' }
        default        { return 'application/octet-stream' }
    }
}

function Convert-UnixToDate([long]$UnixSec, $Tz) {
    $epoch = [DateTimeOffset]::FromUnixTimeSeconds($UnixSec)
    if ($null -ne $Tz) {
        try {
            $et = [System.TimeZoneInfo]::ConvertTime($epoch, $Tz)
            return $et.ToString('yyyy-MM-dd')
        } catch {}
    }
    return $epoch.AddHours(-4).ToString('yyyy-MM-dd')
}

function Convert-UnixToDateTime([long]$UnixSec, $Tz) {
    $epoch = [DateTimeOffset]::FromUnixTimeSeconds($UnixSec)
    if ($null -ne $Tz) {
        try {
            $et = [System.TimeZoneInfo]::ConvertTime($epoch, $Tz)
            return $et.ToString('yyyy-MM-dd HH:mm')
        } catch {}
    }
    return $epoch.AddHours(-4).ToString('yyyy-MM-dd HH:mm')
}

function Get-MarketSessionInfo($Meta) {
    $nowUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $code = 'CLOSED'
    $label = '장마감'
    try {
        $ctp = $Meta.currentTradingPeriod
        if ($null -ne $ctp) {
            if ($ctp.regular -and $nowUnix -ge [long]$ctp.regular.start -and $nowUnix -lt [long]$ctp.regular.end) {
                $code = 'REGULAR'
                $label = '정규장 LIVE'
            } elseif ($ctp.pre -and $nowUnix -ge [long]$ctp.pre.start -and $nowUnix -lt [long]$ctp.pre.end) {
                $code = 'PRE'
                $label = '프리마켓'
            } elseif ($ctp.post -and $nowUnix -ge [long]$ctp.post.start -and $nowUnix -lt [long]$ctp.post.end) {
                $code = 'POST'
                $label = '애프터마켓'
            }
        }
    } catch {}
    return @{ Code = $code; Label = $label }
}

function Invoke-HttpGetText([string]$Url, [string]$UserAgent, [string]$Accept = 'application/json', [int]$TimeoutMs = 9000) {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = 'GET'
    $req.UserAgent = $UserAgent
    $req.Accept = $Accept
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate

    $resp = $req.GetResponse()
    try {
        $ct = [string]$resp.ContentType
        $stream = $resp.GetResponseStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        try {
            $raw = $reader.ReadToEnd()
        } finally {
            $reader.Close()
        }
        return @{ Text = $raw; ContentType = $ct }
    } finally {
        $resp.Close()
    }
}

function Invoke-HttpGetBatchParallel([array]$Requests, [string]$UserAgent, [int]$OverallTimeoutMs = 12000) {
    # Each item in $Requests: @{ Id = '...'; Url = '...'; Accept = '...'; TimeoutMs = 9000 }
    $entries = New-Object System.Collections.Generic.List[object]
    foreach ($item in $Requests) {
        $acc = if ($item.Accept) { $item.Accept } else { 'application/json' }
        $tmo = if ($item.TimeoutMs) { [int]$item.TimeoutMs } else { 9000 }
        try {
            $req = [System.Net.HttpWebRequest]::Create([string]$item.Url)
            $req.Method = 'GET'
            $req.UserAgent = $UserAgent
            $req.Accept = $acc
            $req.Timeout = $tmo
            $req.ReadWriteTimeout = $tmo
            $req.AutomaticDecompression = [System.Net.DecompressionMethods]::GZip -bor [System.Net.DecompressionMethods]::Deflate
            $task = $req.GetResponseAsync()
            $entries.Add(@{ Item = $item; Req = $req; Task = $task; InitErr = $null })
        } catch {
            $entries.Add(@{ Item = $item; Req = $null; Task = $null; InitErr = $_.Exception.Message })
        }
    }

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $OverallTimeoutMs) {
        $pending = 0
        foreach ($e in $entries) {
            if ($null -ne $e.Task -and -not $e.Task.IsCompleted) { $pending++ }
        }
        if ($pending -eq 0) { break }
        Start-Sleep -Milliseconds 30
    }

    $results = @{}
    foreach ($e in $entries) {
        $id = $e.Item.Id
        if ($null -ne $e.InitErr) {
            $results[$id] = @{ Ok = $false; Error = $e.InitErr; Text = $null; ContentType = '' }
            continue
        }
        if (-not $e.Task.IsCompleted) {
            try { $e.Req.Abort() } catch {}
            $results[$id] = @{ Ok = $false; Error = 'Request timed out'; Text = $null; ContentType = '' }
            continue
        }
        if ($e.Task.IsFaulted -or $e.Task.IsCanceled) {
            $exMsg = if ($e.Task.Exception -and $e.Task.Exception.InnerException) { $e.Task.Exception.InnerException.Message } else { 'Request failed' }
            $results[$id] = @{ Ok = $false; Error = $exMsg; Text = $null; ContentType = '' }
            continue
        }
        try {
            $resp = $e.Task.Result
            try {
                $ct = [string]$resp.ContentType
                $stream = $resp.GetResponseStream()
                $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
                try {
                    $txt = $reader.ReadToEnd()
                } finally {
                    $reader.Close()
                }
                $results[$id] = @{ Ok = $true; Error = $null; Text = $txt; ContentType = $ct }
            } finally {
                $resp.Close()
            }
        } catch {
            $results[$id] = @{ Ok = $false; Error = $_.Exception.Message; Text = $null; ContentType = '' }
        }
    }
    return $results
}

function Invoke-YahooChartJson([string]$YahooSymbol, [string]$Range, [string]$Interval, [bool]$IncludePrePost, [int]$TimeoutMs, [string]$UserAgent) {
    $encoded = [System.Uri]::EscapeDataString($YahooSymbol)
    $prePostStr = if ($IncludePrePost) { 'true' } else { 'false' }
    $hosts = @('query1.finance.yahoo.com', 'query2.finance.yahoo.com')
    $lastErr = $null

    foreach ($h in $hosts) {
        $url = "https://$h/v8/finance/chart/${encoded}?range=${Range}&interval=${Interval}&includePrePost=${prePostStr}"
        try {
            $res = Invoke-HttpGetText -Url $url -UserAgent $UserAgent -Accept 'application/json' -TimeoutMs $TimeoutMs
            $json = $res.Text | ConvertFrom-Json
            if (-not $json.chart -or -not $json.chart.result -or $json.chart.result.Count -eq 0) {
                throw "Empty chart result for $YahooSymbol"
            }
            return $json.chart.result[0]
        } catch {
            $lastErr = $_.Exception.Message
        }
    }
    throw "Yahoo fetch failed for ${YahooSymbol}: $lastErr"
}

function Parse-YahooLiveQuoteFromResult($Res, [string]$YahooSymbol, [bool]$CheckExtended, $Shared) {
    $meta = $Res.meta
    $timestamps = $Res.timestamp
    $quote = $Res.indicators.quote[0]
    $session = Get-MarketSessionInfo -Meta $meta
    $tz = $Shared.UsEasternTz

    $bars = New-Object System.Collections.Generic.List[object]
    $seenDates = @{}

    if ($null -ne $timestamps -and $null -ne $quote) {
        for ($i = 0; $i -lt $timestamps.Count; $i++) {
            $c = $quote.close[$i]
            if ($null -eq $c) { continue }
            $o = if ($null -ne $quote.open[$i]) { $quote.open[$i] } else { $c }
            $hi = if ($null -ne $quote.high[$i]) { $quote.high[$i] } else { [Math]::Max([double]$o, [double]$c) }
            $lo = if ($null -ne $quote.low[$i]) { $quote.low[$i] } else { [Math]::Min([double]$o, [double]$c) }
            $v = if ($null -ne $quote.volume[$i]) { $quote.volume[$i] } else { 0 }

            $dt = Convert-UnixToDate ([long]$timestamps[$i]) $tz
            $bar = [ordered]@{
                d  = $dt
                o  = [Math]::Round([double]$o, 4)
                h  = [Math]::Round([double]$hi, 4)
                l  = [Math]::Round([double]$lo, 4)
                c  = [Math]::Round([double]$c, 4)
                rc = [Math]::Round([double]$c, 4)
                v  = [long]$v
            }

            if ($seenDates.ContainsKey($dt)) {
                $bars[$seenDates[$dt]] = $bar
            } else {
                $seenDates[$dt] = $bars.Count
                $bars.Add($bar)
            }
        }
    }

    $rmp = if ($null -ne $meta.regularMarketPrice -and [double]$meta.regularMarketPrice -gt 0) { [Math]::Round([double]$meta.regularMarketPrice, 4) } else { $null }
    $rmt = if ($null -ne $meta.regularMarketTime) { [long]$meta.regularMarketTime } else { 0 }

    if ($null -ne $rmp -and $rmt -gt 0) {
        $rmDate = Convert-UnixToDate $rmt $tz
        $rmHi = if ($null -ne $meta.regularMarketDayHigh -and [double]$meta.regularMarketDayHigh -gt 0) { [Math]::Round([double]$meta.regularMarketDayHigh, 4) } else { $rmp }
        $rmLo = if ($null -ne $meta.regularMarketDayLow -and [double]$meta.regularMarketDayLow -gt 0) { [Math]::Round([double]$meta.regularMarketDayLow, 4) } else { $rmp }
        $rmVol = if ($null -ne $meta.regularMarketVolume -and [long]$meta.regularMarketVolume -ge 0) { [long]$meta.regularMarketVolume } else { 0 }

        if ($seenDates.ContainsKey($rmDate)) {
            $idx = $seenDates[$rmDate]
            $existing = $bars[$idx]
            $existing.c = $rmp
            $existing.rc = $rmp
            $existing.h = [Math]::Round([Math]::Max([double]$existing.h, [Math]::Max($rmHi, $rmp)), 4)
            $existing.l = [Math]::Round([Math]::Min([double]$existing.l, [Math]::Min($rmLo, $rmp)), 4)
            if ($rmVol -gt [long]$existing.v) { $existing.v = $rmVol }
            $bars[$idx] = $existing
        } elseif ($bars.Count -eq 0 -or $rmDate -gt $bars[$bars.Count - 1].d) {
            $bars.Add([ordered]@{
                d  = $rmDate
                o  = $rmp
                h  = [Math]::Round([Math]::Max($rmHi, $rmp), 4)
                l  = [Math]::Round([Math]::Min($rmLo, $rmp), 4)
                c  = $rmp
                rc = $rmp
                v  = $rmVol
            })
        }
    }

    $extPrice = $null; $extTime = $null; $extSession = $null
    if ($CheckExtended -and ($session.Code -eq 'PRE' -or $session.Code -eq 'POST')) {
        try {
            $extRes = Invoke-YahooChartJson -YahooSymbol $YahooSymbol -Range '1d' -Interval '1m' -IncludePrePost $true -TimeoutMs 5500 -UserAgent $Shared.UserAgent
            $extTs = $extRes.timestamp
            $extCloses = $extRes.indicators.quote[0].close
            if ($null -ne $extTs -and $null -ne $extCloses) {
                for ($k = $extCloses.Count - 1; $k -ge 0; $k--) {
                    if ($null -ne $extCloses[$k] -and [double]$extCloses[$k] -gt 0) {
                        $extPrice = [Math]::Round([double]$extCloses[$k], 4)
                        $extTime = [long]$extTs[$k]
                        $extSession = $session.Code
                        break
                    }
                }
            }
        } catch {}
    }

    $prevClose = $meta.previousClose
    if ($null -eq $prevClose -or [double]$prevClose -le 0) {
        if ($bars.Count -ge 2) { $prevClose = $bars[$bars.Count - 2].c }
        else { $prevClose = $meta.chartPreviousClose }
    }

    return [ordered]@{
        source = 'yahoo'
        symbol = $YahooSymbol
        regularMarketPrice = $rmp
        regularMarketTime = $rmt
        previousClose = if ($null -ne $prevClose) { [Math]::Round([double]$prevClose, 4) } else { $null }
        marketSession = $session.Code
        marketSessionLabel = $session.Label
        extPrice = $extPrice
        extTime = $extTime
        extSession = $extSession
        recentBars = $bars
    }
}

function Invoke-BinanceJson([string]$Url, [string]$UserAgent, [int]$TimeoutMs = 4500) {
    try {
        $res = Invoke-HttpGetText -Url $Url -UserAgent $UserAgent -Accept 'application/json' -TimeoutMs $TimeoutMs
        $trimmed = if ($res.Text) { $res.Text.TrimStart() } else { '' }
        if ($res.ContentType -match 'html' -or $trimmed.StartsWith('<')) {
            throw 'BINANCE_BLOCKED: 현재 네트워크 방화벽에 의해 바이낸스 접속이 차단되었습니다.'
        }
        if (-not $trimmed) { throw 'BINANCE_ERROR: 바이낸스 응답이 비어 있습니다.' }
        return ($trimmed | ConvertFrom-Json)
    } catch {
        $msg = $_.Exception.Message
        if ($msg -match 'BINANCE_BLOCKED') { throw $msg }
        if ($msg -match '프로토콜 위반|protocol violation|ResponseHeader|강제로 끊겼습니다|forcibly closed|연결할 수 없습니다|Unable to connect|시간이 초과|timed out') {
            throw 'BINANCE_BLOCKED: 바이낸스 접속 불가 (네트워크 차단 또는 지역 제한)'
        }
        throw "BINANCE_ERROR: $msg"
    }
}

function Get-BinanceSoxlQuote([bool]$ForceRefresh, $Shared) {
    $nowUtc = [DateTime]::UtcNow
    if (-not $ForceRefresh -and $nowUtc -lt $Shared.BinanceBlockedUntilUtc) {
        return [ordered]@{
            ok = $false; blocked = $true; status = 'blocked'; symbol = 'SOXLUSDT'
            reason = $Shared.BinanceBlockReason; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
    }
    if (-not $ForceRefresh -and $null -ne $Shared.BinanceQuoteData) {
        if (($nowUtc - $Shared.BinanceQuoteFetchedAtUtc).TotalSeconds -lt 45) {
            return $Shared.BinanceQuoteData
        }
    }

    try {
        $ticker = Invoke-BinanceJson -Url 'https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=SOXLUSDT' -UserAgent $Shared.UserAgent -TimeoutMs 4000
        $prem = Invoke-BinanceJson -Url 'https://fapi.binance.com/fapi/v1/premiumIndex?symbol=SOXLUSDT' -UserAgent $Shared.UserAgent -TimeoutMs 4000

        $lastP = [Math]::Round([double]$ticker.lastPrice, 4)
        if ($lastP -le 0) { throw 'BINANCE_ERROR: Invalid SOXLUSDT price' }

        $chgPct = [Math]::Round([double]$ticker.priceChangePercent, 2)
        $markP = if ($prem -and $prem.markPrice) { [Math]::Round([double]$prem.markPrice, 4) } else { $lastP }
        $idxP = if ($prem -and $prem.indexPrice) { [Math]::Round([double]$prem.indexPrice, 4) } else { $null }
        $fundPct = if ($prem -and $null -ne $prem.lastFundingRate) { [Math]::Round([double]$prem.lastFundingRate * 100, 4) } else { $null }
        $nextFundKst = ''
        if ($prem -and $prem.nextFundingTime) {
            try { $nextFundKst = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$prem.nextFundingTime).ToLocalTime().ToString('HH:mm') } catch {}
        }

        $data = [ordered]@{
            ok = $true; blocked = $false; status = 'live'; symbol = 'SOXLUSDT'
            exchange = 'Binance Futures (24/7)'
            lastPrice = $lastP; priceChangePercent = $chgPct
            high24h = [Math]::Round([double]$ticker.highPrice, 4)
            low24h = [Math]::Round([double]$ticker.lowPrice, 4)
            volume24h = [Math]::Round([double]$ticker.volume, 2)
            quoteVolume24h = [Math]::Round([double]$ticker.quoteVolume, 2)
            markPrice = $markP; indexPrice = $idxP; fundingRatePct = $fundPct; nextFundingKst = $nextFundKst
            fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        $Shared.BinanceBlockedUntilUtc = [DateTime]::MinValue
        $Shared.BinanceBlockReason = ''
        $Shared.BinanceQuoteFetchedAtUtc = $nowUtc
        $Shared.BinanceQuoteData = $data
        return $data
    } catch {
        $errMsg = $_.Exception.Message
        $isBlocked = ($errMsg -match 'BINANCE_BLOCKED')
        $cleanReason = ($errMsg -replace '^BINANCE_(BLOCKED|ERROR):\s*', '').Trim()
        if ($isBlocked) {
            $Shared.BinanceBlockedUntilUtc = $nowUtc.AddMinutes(10)
            $Shared.BinanceBlockReason = $cleanReason
        }
        if ($null -ne $Shared.BinanceQuoteData -and -not $isBlocked) { return $Shared.BinanceQuoteData }
        return [ordered]@{
            ok = $false; blocked = $isBlocked; status = if ($isBlocked) { 'blocked' } else { 'error' }
            symbol = 'SOXLUSDT'; reason = $cleanReason; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
    }
}

function Get-LiveQuotePayload([bool]$ForceRefresh, $Shared) {
    $nowUtc = [DateTime]::UtcNow
    if (-not $ForceRefresh -and $null -ne $Shared.LiveQuoteJson) {
        if (($nowUtc - $Shared.LiveQuoteFetchedAtUtc).TotalSeconds -lt 45) {
            return @{ Json = $Shared.LiveQuoteJson; FromCache = $true }
        }
    }

    # Fetch all 6 Yahoo symbols in parallel!
    $reqs = @()
    foreach ($spec in $Shared.SymbolSpecs) {
        $enc = [System.Uri]::EscapeDataString($spec.Yahoo)
        $reqs += @{ Id = $spec.Key; Url = "https://query1.finance.yahoo.com/v8/finance/chart/${enc}?range=5d&interval=1d&includePrePost=false"; TimeoutMs = 7000 }
    }
    $batch = Invoke-HttpGetBatchParallel -Requests $reqs -UserAgent $Shared.UserAgent -OverallTimeoutMs 8500

    $quotesMap = [ordered]@{}
    $errors = New-Object System.Collections.Generic.List[string]
    $sourcesUsed = New-Object System.Collections.Generic.HashSet[string]

    foreach ($spec in $Shared.SymbolSpecs) {
        $key = $spec.Key
        $r = $batch[$key]
        $parsed = $null
        try {
            if ($r -and $r.Ok -and $r.Text) {
                $j = $r.Text | ConvertFrom-Json
                if ($j.chart -and $j.chart.result -and $j.chart.result.Count -gt 0) {
                    $parsed = Parse-YahooLiveQuoteFromResult -Res $j.chart.result[0] -YahooSymbol $spec.Yahoo -CheckExtended:($key -eq 'SOXL') -Shared $Shared
                }
            }
            if ($null -eq $parsed) {
                $fallbackRes = Invoke-YahooChartJson -YahooSymbol $spec.Yahoo -Range '5d' -Interval '1d' -IncludePrePost $false -TimeoutMs 6500 -UserAgent $Shared.UserAgent
                $parsed = Parse-YahooLiveQuoteFromResult -Res $fallbackRes -YahooSymbol $spec.Yahoo -CheckExtended:($key -eq 'SOXL') -Shared $Shared
            }
            $quotesMap[$key] = $parsed
            $null = $sourcesUsed.Add('Yahoo Finance')
        } catch {
            $errors.Add("${key}: $($_.Exception.Message)")
        }
    }

    if (-not $quotesMap.Contains('SOXL')) {
        if ($null -ne $Shared.LiveQuoteJson) {
            return @{ Json = $Shared.LiveQuoteJson; FromCache = $true }
        }
        $errPayload = [ordered]@{
            ok = $false; error = '실시간 시세 조회에 실패했습니다. 네트워크 상태를 확인해 주세요.'
            details = $errors; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        return @{ Json = ($errPayload | ConvertTo-Json -Depth 6 -Compress); FromCache = $false }
    }

    if (-not $quotesMap.Contains('SOXX') -and $quotesMap.Contains('SOX')) {
        $quotesMap['SOXX'] = $quotesMap['SOX']
    }

    $soxlQ = $quotesMap['SOXL']
    $binanceQ = Get-BinanceSoxlQuote -ForceRefresh:$ForceRefresh -Shared $Shared
    $payload = [ordered]@{
        ok = $true
        fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        fetchedAtEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        sources = @($sourcesUsed)
        warnings = $errors
        marketSession = $soxlQ.marketSession
        marketSessionLabel = $soxlQ.marketSessionLabel
        quotes = $quotesMap
        binance = $binanceQ
    }

    $jsonStr = $payload | ConvertTo-Json -Depth 8 -Compress
    $Shared.LiveQuoteFetchedAtUtc = $nowUtc
    $Shared.LiveQuoteJson = $jsonStr
    return @{ Json = $jsonStr; FromCache = $false }
}

function Parse-YahooSeriesFromResult($Res, [string]$YahooSymbol, $Shared) {
    $meta = $Res.meta
    $timestamps = $Res.timestamp
    $quote = $Res.indicators.quote[0]
    $adjList = if ($Res.indicators.adjclose -and $Res.indicators.adjclose.Count -gt 0) { $Res.indicators.adjclose[0].adjclose } else { $null }
    $tz = $Shared.UsEasternTz

    $bars = New-Object System.Collections.Generic.List[object]
    $seenDates = @{}

    for ($i = 0; $i -lt $timestamps.Count; $i++) {
        $c = $quote.close[$i]
        if ($null -eq $c) { continue }
        $o = if ($null -ne $quote.open[$i]) { $quote.open[$i] } else { $c }
        $hi = if ($null -ne $quote.high[$i]) { $quote.high[$i] } else { [Math]::Max($o, $c) }
        $lo = if ($null -ne $quote.low[$i]) { $quote.low[$i] } else { [Math]::Min($o, $c) }
        $v = if ($null -ne $quote.volume[$i]) { $quote.volume[$i] } else { 0 }

        $adj = [double]$c
        if ($null -ne $adjList -and $i -lt $adjList.Count -and $null -ne $adjList[$i] -and [double]$adjList[$i] -gt 0) {
            $adj = [double]$adjList[$i]
        }
        $factor = 1.0
        if (-not $YahooSymbol.StartsWith('^') -and [double]$c -gt 0 -and $adj -gt 0) {
            $factor = $adj / [double]$c
        }

        $dt = Convert-UnixToDate ([long]$timestamps[$i]) $tz
        $bar = [ordered]@{
            d  = $dt
            o  = [Math]::Round([double]$o * $factor, 4)
            h  = [Math]::Round([double]$hi * $factor, 4)
            l  = [Math]::Round([double]$lo * $factor, 4)
            c  = [Math]::Round([double]$c * $factor, 4)
            rc = [Math]::Round([double]$c, 4)
            v  = [long]$v
        }
        if ($seenDates.ContainsKey($dt)) { $bars[$seenDates[$dt]] = $bar }
        else { $seenDates[$dt] = $bars.Count; $bars.Add($bar) }
    }

    if ($bars.Count -lt 30) { throw "Insufficient bars ($($bars.Count)) for $YahooSymbol" }

    return [ordered]@{
        source = 'yahoo'; symbol = $YahooSymbol; currency = $meta.currency
        regularMarketPrice = $meta.regularMarketPrice; previousClose = $meta.chartPreviousClose
        exchangeName = $meta.exchangeName; bars = $bars
    }
}

function Fetch-StooqSeries([string]$StooqSymbol, [string]$Range, [string]$UserAgent) {
    $encoded = [System.Uri]::EscapeDataString($StooqSymbol)
    $url = "https://stooq.com/q/d/l/?s=${encoded}&i=d"
    $res = Invoke-HttpGetText -Url $url -UserAgent $UserAgent -Accept 'text/csv,*/*' -TimeoutMs 12000
    $lines = $res.Text -split "`r?`n"
    if ($lines.Count -lt 40 -or -not $lines[0].StartsWith('Date,')) { throw "Invalid Stooq CSV for $StooqSymbol" }

    $years = 10
    if ($Range -match '^(\d+)y$') { $years = [int]$Matches[1] }
    elseif ($Range -eq 'max') { $years = 30 }
    $cutoff = (Get-Date).AddYears(-$years).ToString('yyyy-MM-dd')

    $bars = New-Object System.Collections.Generic.List[object]
    for ($i = 1; $i -lt $lines.Count; $i++) {
        $line = $lines[$i].Trim()
        if (-not $line) { continue }
        $parts = $line -split ','
        if ($parts.Count -lt 5) { continue }
        $dt = $parts[0]
        if ($dt -lt $cutoff) { continue }
        try {
            $o = [double]$parts[1]; $h = [double]$parts[2]; $l = [double]$parts[3]; $c = [double]$parts[4]
            $v = if ($parts.Count -ge 6 -and $parts[5] -ne '') { [long][double]$parts[5] } else { 0 }
            if ($c -le 0) { continue }
            $bars.Add([ordered]@{
                d = $dt; o = [Math]::Round($o, 4); h = [Math]::Round($h, 4)
                l = [Math]::Round($l, 4); c = [Math]::Round($c, 4); rc = [Math]::Round($c, 4); v = $v
            })
        } catch { continue }
    }
    if ($bars.Count -lt 30) { throw "Insufficient Stooq bars for $StooqSymbol" }
    return [ordered]@{
        source = 'stooq'; symbol = $StooqSymbol; currency = 'USD'
        regularMarketPrice = $bars[$bars.Count - 1].c
        previousClose = if ($bars.Count -ge 2) { $bars[$bars.Count - 2].c } else { $bars[0].c }
        exchangeName = 'STOOQ'; bars = $bars
    }
}

function Get-MarketDataPayload([string]$Range, [bool]$ForceRefresh, $Shared) {
    $allowedRanges = @('1y', '2y', '5y', '10y', 'max')
    if ($allowedRanges -notcontains $Range) { $Range = '10y' }

    $nowUtc = [DateTime]::UtcNow
    # 1. Check in-memory cache per range (20 min TTL)
    if (-not $ForceRefresh -and $Shared.MarketCache.ContainsKey($Range)) {
        $entry = $Shared.MarketCache[$Range]
        if (($nowUtc - $entry.FetchedAtUtc).TotalMinutes -lt 20) {
            return @{ Json = $entry.Json; FromCache = $true }
        }
    }

    # 2. Check disk cache
    $cacheFile = $Shared.CacheFile
    if (-not $ForceRefresh -and (Test-Path $cacheFile)) {
        try {
            $ageMinutes = ((Get-Date) - (Get-Item $cacheFile).LastWriteTime).TotalMinutes
            if ($ageMinutes -lt 20) {
                $cachedRaw = [System.IO.File]::ReadAllText($cacheFile, [System.Text.Encoding]::UTF8)
                $cachedObj = $cachedRaw | ConvertFrom-Json
                if ($cachedObj.range -eq $Range -and $cachedObj.series -and $cachedObj.series.SOXL) {
                    $Shared.MarketCache[$Range] = @{ FetchedAtUtc = (Get-Item $cacheFile).LastWriteTimeUtc; Json = $cachedRaw }
                    return @{ Json = $cachedRaw; FromCache = $true }
                }
            }
        } catch {}
    }

    # 3. Parallel Yahoo fetch for all 6 symbols!
    $reqs = @()
    foreach ($spec in $Shared.SymbolSpecs) {
        $enc = [System.Uri]::EscapeDataString($spec.Yahoo)
        $reqs += @{ Id = $spec.Key; Url = "https://query1.finance.yahoo.com/v8/finance/chart/${enc}?range=${Range}&interval=1d&includePrePost=false&events=div%2Csplits"; TimeoutMs = 12000 }
    }
    $batch = Invoke-HttpGetBatchParallel -Requests $reqs -UserAgent $Shared.UserAgent -OverallTimeoutMs 13000

    $seriesMap = [ordered]@{}
    $errors = New-Object System.Collections.Generic.List[string]
    $sourcesUsed = New-Object System.Collections.Generic.HashSet[string]

    foreach ($spec in $Shared.SymbolSpecs) {
        $key = $spec.Key
        $fetched = $null
        $r = $batch[$key]
        try {
            if ($r -and $r.Ok -and $r.Text) {
                $j = $r.Text | ConvertFrom-Json
                if ($j.chart -and $j.chart.result -and $j.chart.result.Count -gt 0) {
                    $fetched = Parse-YahooSeriesFromResult -Res $j.chart.result[0] -YahooSymbol $spec.Yahoo -Shared $Shared
                    $null = $sourcesUsed.Add('Yahoo Finance')
                }
            }
            if ($null -eq $fetched) {
                # Try query2 then Stooq fallback
                $res2 = Invoke-YahooChartJson -YahooSymbol $spec.Yahoo -Range $Range -Interval '1d' -IncludePrePost $false -TimeoutMs 10000 -UserAgent $Shared.UserAgent
                $fetched = Parse-YahooSeriesFromResult -Res $res2 -YahooSymbol $spec.Yahoo -Shared $Shared
                $null = $sourcesUsed.Add('Yahoo Finance')
            }
        } catch {
            $yErr = $_.Exception.Message
            try {
                $fetched = Fetch-StooqSeries -StooqSymbol $spec.Stooq -Range $Range -UserAgent $Shared.UserAgent
                $null = $sourcesUsed.Add('Stooq')
            } catch {
                $errors.Add("${key}: Yahoo($yErr) | Stooq($($_.Exception.Message))")
            }
        }
        if ($null -ne $fetched) {
            $fetched['name'] = $spec.Name
            $seriesMap[$key] = $fetched
        }
    }

    if (-not $seriesMap.Contains('SOXL')) {
        if (Test-Path $cacheFile) {
            $cachedRaw = [System.IO.File]::ReadAllText($cacheFile, [System.Text.Encoding]::UTF8)
            return @{ Json = $cachedRaw; FromCache = $true }
        }
        $errPayload = [ordered]@{
            ok = $false
            error = '실시간 시세 서버(Yahoo Finance / Stooq)에 연결할 수 없습니다. 네트워크/방화벽 상태를 확인하거나 CSV 파일을 업로드해 주세요.'
            details = $errors; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        return @{ Json = ($errPayload | ConvertTo-Json -Depth 6 -Compress); FromCache = $false }
    }

    if (-not $seriesMap.Contains('SOXX') -and $seriesMap.Contains('SOX')) {
        $seriesMap['SOXX'] = $seriesMap['SOX']
    }

    $payload = [ordered]@{
        ok = $true; range = $Range
        fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        fetchedAtEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        sources = @($sourcesUsed); warnings = $errors; series = $seriesMap
    }

    $jsonStr = $payload | ConvertTo-Json -Depth 10 -Compress
    $Shared.MarketCache[$Range] = @{ FetchedAtUtc = $nowUtc; Json = $jsonStr }
    try {
        [System.Threading.Monitor]::Enter($Shared.FileLock)
        try {
            [System.IO.File]::WriteAllText($cacheFile, $jsonStr, [System.Text.UTF8Encoding]::new($false))
        } finally {
            [System.Threading.Monitor]::Exit($Shared.FileLock)
        }
    } catch {}

    return @{ Json = $jsonStr; FromCache = $false }
}

function Get-BinanceIntradayPayload([string]$Interval, [int]$Limit, [bool]$ForceRefresh, $Shared) {
    $allowedIntervals = @('5m', '15m', '30m', '1h')
    if ($allowedIntervals -notcontains $Interval) { $Interval = '15m' }
    if ($Limit -lt 50) { $Limit = 50 }
    if ($Limit -gt 1000) { $Limit = 1000 }

    $cacheKey = "binance_${Interval}_${Limit}"
    $nowUtc = [DateTime]::UtcNow

    if (-not $ForceRefresh -and $nowUtc -lt $Shared.BinanceBlockedUntilUtc) {
        $blk = [ordered]@{
            ok = $false; blocked = $true; source = 'binance'; fallbackHint = 'yahoo'
            error = $Shared.BinanceBlockReason; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        return @{ Json = ($blk | ConvertTo-Json -Depth 5 -Compress); FromCache = $false }
    }

    if (-not $ForceRefresh -and $Shared.IntradayCache.ContainsKey($cacheKey)) {
        $entry = $Shared.IntradayCache[$cacheKey]
        if (($nowUtc - $entry.FetchedAtUtc).TotalSeconds -lt 50) {
            return @{ Json = $entry.Json; FromCache = $true }
        }
    }

    try {
        $klines = Invoke-BinanceJson -Url "https://fapi.binance.com/fapi/v1/klines?symbol=SOXLUSDT&interval=${Interval}&limit=${Limit}" -UserAgent $Shared.UserAgent -TimeoutMs 5500
        $bars = New-Object System.Collections.Generic.List[object]
        foreach ($k in $klines) {
            if ($null -eq $k -or $k.Count -lt 6) { continue }
            $openMs = [long]$k[0]
            $o = [Math]::Round([double]$k[1], 4); $hi = [Math]::Round([double]$k[2], 4)
            $lo = [Math]::Round([double]$k[3], 4); $c = [Math]::Round([double]$k[4], 4)
            $v = [long][Math]::Round([double]$k[5])
            if ($c -le 0) { continue }
            $dtKst = [DateTimeOffset]::FromUnixTimeMilliseconds($openMs).ToLocalTime().ToString('yyyy-MM-dd HH:mm')
            $bars.Add([ordered]@{ d = $dtKst; o = $o; h = $hi; l = $lo; c = $c; rc = $c; v = $v })
        }
        if ($bars.Count -lt 10) { throw 'BINANCE_ERROR: 바이낸스 15분봉 데이터가 부족합니다.' }

        $bq = Get-BinanceSoxlQuote -ForceRefresh:$ForceRefresh -Shared $Shared
        $payload = [ordered]@{
            ok = $true; blocked = $false; source = 'binance'; timezone = 'KST'
            interval = $Interval; range = "${Limit}bars"; isIntraday = $true
            fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
            sources = @('Binance Futures (24/7)'); warnings = @(); binance = $bq
            series = [ordered]@{
                SOXL = [ordered]@{
                    source = 'binance'; symbol = 'SOXLUSDT'; name = 'Binance SOXLUSDT Perpetual (24/7)'
                    interval = $Interval; regularMarketPrice = $bars[$bars.Count - 1].c; bars = $bars
                }
            }
        }
        $jsonStr = $payload | ConvertTo-Json -Depth 10 -Compress
        $Shared.BinanceBlockedUntilUtc = [DateTime]::MinValue
        $Shared.BinanceBlockReason = ''
        $Shared.IntradayCache[$cacheKey] = @{ FetchedAtUtc = $nowUtc; Json = $jsonStr }
        return @{ Json = $jsonStr; FromCache = $false }
    } catch {
        $errMsg = $_.Exception.Message
        $isBlocked = ($errMsg -match 'BINANCE_BLOCKED')
        $cleanReason = ($errMsg -replace '^BINANCE_(BLOCKED|ERROR):\s*', '').Trim()
        if ($isBlocked) {
            $Shared.BinanceBlockedUntilUtc = $nowUtc.AddMinutes(10)
            $Shared.BinanceBlockReason = $cleanReason
        }
        if ($Shared.IntradayCache.ContainsKey($cacheKey) -and -not $isBlocked) {
            return @{ Json = $Shared.IntradayCache[$cacheKey].Json; FromCache = $true }
        }
        $errPayload = [ordered]@{
            ok = $false; blocked = $isBlocked; source = 'binance'; fallbackHint = 'yahoo'
            error = $cleanReason; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        return @{ Json = ($errPayload | ConvertTo-Json -Depth 5 -Compress); FromCache = $false }
    }
}

function Get-IntradayPayload([string]$Interval, [string]$Range, [bool]$ForceRefresh, $Shared) {
    $allowedIntervals = @('5m', '15m', '30m', '60m')
    if ($allowedIntervals -notcontains $Interval) { $Interval = '15m' }
    $allowedRanges = @('1d', '5d', '1mo', '60d')
    if ($allowedRanges -notcontains $Range) { $Range = '60d' }

    $cacheKey = "${Interval}_${Range}"
    $nowUtc = [DateTime]::UtcNow
    if (-not $ForceRefresh -and $Shared.IntradayCache.ContainsKey($cacheKey)) {
        $entry = $Shared.IntradayCache[$cacheKey]
        if (($nowUtc - $entry.FetchedAtUtc).TotalSeconds -lt 50) {
            return @{ Json = $entry.Json; FromCache = $true }
        }
    }

    $intradaySpecs = @(
        @{ Key = 'SOXL'; Yahoo = 'SOXL'; Name = 'Direxion Daily Semiconductor Bull 3X' },
        @{ Key = 'SOXX'; Yahoo = 'SOXX'; Name = 'iShares Semiconductor ETF' },
        @{ Key = 'VIX';  Yahoo = '^VIX'; Name = 'CBOE Volatility Index' }
    )

    $reqs = @()
    foreach ($spec in $intradaySpecs) {
        $enc = [System.Uri]::EscapeDataString($spec.Yahoo)
        $reqs += @{ Id = $spec.Key; Url = "https://query1.finance.yahoo.com/v8/finance/chart/${enc}?range=${Range}&interval=${Interval}&includePrePost=false"; TimeoutMs = 9500 }
    }
    $batch = Invoke-HttpGetBatchParallel -Requests $reqs -UserAgent $Shared.UserAgent -OverallTimeoutMs 10500

    $seriesMap = [ordered]@{}
    $errors = New-Object System.Collections.Generic.List[string]
    $sourcesUsed = New-Object System.Collections.Generic.HashSet[string]
    $tz = $Shared.UsEasternTz

    foreach ($spec in $intradaySpecs) {
        $key = $spec.Key
        try {
            $resObj = $null
            $r = $batch[$key]
            if ($r -and $r.Ok -and $r.Text) {
                $j = $r.Text | ConvertFrom-Json
                if ($j.chart -and $j.chart.result -and $j.chart.result.Count -gt 0) { $resObj = $j.chart.result[0] }
            }
            if ($null -eq $resObj) {
                $resObj = Invoke-YahooChartJson -YahooSymbol $spec.Yahoo -Range $Range -Interval $Interval -IncludePrePost $false -TimeoutMs 8000 -UserAgent $Shared.UserAgent
            }
            $meta = $resObj.meta; $timestamps = $resObj.timestamp; $quote = $resObj.indicators.quote[0]
            $session = Get-MarketSessionInfo -Meta $meta
            $bars = New-Object System.Collections.Generic.List[object]
            $seenKeys = @{}

            if ($null -ne $timestamps -and $null -ne $quote) {
                for ($i = 0; $i -lt $timestamps.Count; $i++) {
                    $c = $quote.close[$i]
                    if ($null -eq $c) { continue }
                    $o = if ($null -ne $quote.open[$i]) { $quote.open[$i] } else { $c }
                    $hi = if ($null -ne $quote.high[$i]) { $quote.high[$i] } else { [Math]::Max([double]$o, [double]$c) }
                    $lo = if ($null -ne $quote.low[$i]) { $quote.low[$i] } else { [Math]::Min([double]$o, [double]$c) }
                    $v = if ($null -ne $quote.volume[$i]) { $quote.volume[$i] } else { 0 }
                    $dt = Convert-UnixToDateTime ([long]$timestamps[$i]) $tz
                    $bar = [ordered]@{ d = $dt; o = [Math]::Round([double]$o, 4); h = [Math]::Round([double]$hi, 4); l = [Math]::Round([double]$lo, 4); c = [Math]::Round([double]$c, 4); rc = [Math]::Round([double]$c, 4); v = [long]$v }
                    if ($seenKeys.ContainsKey($dt)) { $bars[$seenKeys[$dt]] = $bar }
                    else { $seenKeys[$dt] = $bars.Count; $bars.Add($bar) }
                }
            }
            if ($bars.Count -lt 10) { throw "Insufficient intraday bars ($($bars.Count))" }
            if ($session.Code -eq 'REGULAR' -and $null -ne $meta.regularMarketPrice -and [double]$meta.regularMarketPrice -gt 0) {
                $rmp = [Math]::Round([double]$meta.regularMarketPrice, 4)
                $last = $bars[$bars.Count - 1]
                $last.c = $rmp; $last.rc = $rmp
                if ($rmp -gt [double]$last.h) { $last.h = $rmp }
                if ($rmp -lt [double]$last.l) { $last.l = $rmp }
                $bars[$bars.Count - 1] = $last
            }
            $seriesMap[$key] = [ordered]@{
                source = 'yahoo'; symbol = $spec.Yahoo; name = $spec.Name; interval = $Interval
                regularMarketPrice = $meta.regularMarketPrice; previousClose = $meta.chartPreviousClose
                marketSession = $session.Code; marketSessionLabel = $session.Label; bars = $bars
            }
            $null = $sourcesUsed.Add('Yahoo Finance')
        } catch {
            $errors.Add("${key}: $($_.Exception.Message)")
        }
    }

    if (-not $seriesMap.Contains('SOXL')) {
        if ($Shared.IntradayCache.ContainsKey($cacheKey)) { return @{ Json = $Shared.IntradayCache[$cacheKey].Json; FromCache = $true } }
        $errPayload = [ordered]@{
            ok = $false; error = '15분봉 실시간 차트 데이터를 가져오지 못했습니다. 잠시 후 다시 시도해 주세요.'
            details = $errors; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        }
        return @{ Json = ($errPayload | ConvertTo-Json -Depth 6 -Compress); FromCache = $false }
    }

    $payload = [ordered]@{
        ok = $true; interval = $Interval; range = $Range; isIntraday = $true
        fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        sources = @($sourcesUsed); warnings = $errors; series = $seriesMap
    }
    $jsonStr = $payload | ConvertTo-Json -Depth 10 -Compress
    $Shared.IntradayCache[$cacheKey] = @{ FetchedAtUtc = $nowUtc; Json = $jsonStr }
    return @{ Json = $jsonStr; FromCache = $false }
}

function Get-NewsSentiment([string]$Title, [string]$Category = '') {
    $t = if ($Title) { $Title.ToLowerInvariant() } else { '' }
    $posPatterns = @(
        '급등','상승','반등','강세','호실적','서프라이즈','사상 최대','신고가','금리 인하','인하 기대','수주','돌파','목표가 상향','투자의견 상향','훈풍','랠리','수혜','확대',
        'rally','soar','jump','gain','beat','record high','rate cut','dovish','upgrade','bullish','strong demand','breakout','boom','outperform','optimism'
    )
    $negPatterns = @(
        '급락','하락','약세','폭락','우려','쇼크','규제','수출 통제','관세','금리 상승','금리 급등','국채 금리 급등','인플레이션','매파','하향','경고','충격','위축','둔화','매도세','공포','전쟁','정점론','고점론',
        'plunge','drop','fall','slump','selloff','sell-off','tariff','ban','export control','curb','yield jump','yield surge','pce surge','cpi surge','inflation','hawkish','downgrade','miss','fear','recession','warning','crash','tumble'
    )
    $isRateShock = ($Category -eq 'bond' -or $t -match 'yield|treasury|pce|cpi|inflation|국채|금리|물가') -and ($t -match 'surge|jump|rise|soar|급등|상승|치솟')
    if ($isRateShock) { return @{ Code = 'negative'; Label = '악재·경계' } }

    $posHits = 0
    foreach ($p in $posPatterns) { if ($t.Contains($p)) { $posHits++ } }
    if ($t.Contains('surge') -and -not $isRateShock) { $posHits++ }
    $negHits = 0
    foreach ($n in $negPatterns) { if ($t.Contains($n)) { $negHits++ } }

    if ($posHits -gt $negHits) { return @{ Code = 'positive'; Label = '호재 우위' } }
    if ($negHits -gt $posHits) { return @{ Code = 'negative'; Label = '악재·경계' } }
    return @{ Code = 'neutral'; Label = '중립·속보' }
}

function Parse-RssFeedText([string]$RawXml, [string]$Category, [string]$CategoryLabel, [string]$Lang, [int]$MaxItems = 8) {
    $items = New-Object System.Collections.Generic.List[object]
    [xml]$xmlDoc = $RawXml
    $nodes = $xmlDoc.rss.channel.item
    if ($null -eq $nodes) { return @() }

    $count = 0
    foreach ($node in $nodes) {
        if ($count -ge $MaxItems) { break }
        $rawTitle = [string]$node.title
        if (-not $rawTitle) { continue }
        $rawTitle = [System.Net.WebUtility]::HtmlDecode($rawTitle).Trim()

        $sourceName = ''
        if ($null -ne $node.source) {
            if ($node.source -is [string]) { $sourceName = $node.source.Trim() }
            elseif ($node.source.InnerText) { $sourceName = $node.source.InnerText.Trim() }
        }
        $cleanTitle = $rawTitle
        $dashIdx = $rawTitle.LastIndexOf(' - ')
        if ($dashIdx -gt 12) {
            $tail = $rawTitle.Substring($dashIdx + 3).Trim()
            if ($tail.Length -gt 0 -and $tail.Length -le 45) {
                if (-not $sourceName) { $sourceName = $tail }
                $cleanTitle = $rawTitle.Substring(0, $dashIdx).Trim()
            }
        }
        if (-not $sourceName) { $sourceName = if ($Lang -eq 'ko') { '구글 뉴스' } else { 'US Market News' } }
        $link = [string]$node.link
        if (-not $link) { continue }

        $pubUnix = 0L; $pubLocal = ''
        try {
            $dto = [DateTimeOffset]::Parse([string]$node.pubDate, [System.Globalization.CultureInfo]::InvariantCulture)
            $pubUnix = $dto.ToUnixTimeSeconds()
            $pubLocal = $dto.ToLocalTime().ToString('MM-dd HH:mm')
        } catch {
            $pubUnix = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - ($count * 60)
            $pubLocal = (Get-Date).ToString('MM-dd HH:mm')
        }

        $sent = Get-NewsSentiment -Title $cleanTitle -Category $Category
        $items.Add([ordered]@{
            title = $cleanTitle; link = $link.Trim(); source = $sourceName
            category = $Category; categoryLabel = $CategoryLabel; lang = $Lang
            pubUnix = $pubUnix; pubTime = $pubLocal
            sentiment = $sent.Code; sentimentLabel = $sent.Label
        })
        $count++
    }
    return ,$items.ToArray()
}

function Get-NewsPayload([bool]$ForceRefresh, $Shared) {
    $nowUtc = [DateTime]::UtcNow
    if (-not $ForceRefresh -and $null -ne $Shared.NewsJson) {
        if (($nowUtc - $Shared.NewsFetchedAtUtc).TotalMinutes -lt 60) {
            return @{ Json = $Shared.NewsJson; FromCache = $true }
        }
    }

    $newsFile = $Shared.NewsCacheFile
    if (-not $ForceRefresh -and (Test-Path $newsFile)) {
        try {
            $ageMin = ((Get-Date) - (Get-Item $newsFile).LastWriteTime).TotalMinutes
            if ($ageMin -lt 60) {
                $cachedRaw = [System.IO.File]::ReadAllText($newsFile, [System.Text.Encoding]::UTF8)
                $cachedObj = $cachedRaw | ConvertFrom-Json
                if ($cachedObj.ok -and $cachedObj.items -and $cachedObj.items.Count -gt 0) {
                    $Shared.NewsFetchedAtUtc = (Get-Item $newsFile).LastWriteTimeUtc
                    $Shared.NewsJson = $cachedRaw
                    return @{ Json = $cachedRaw; FromCache = $true }
                }
            }
        } catch {}
    }

    $feeds = @(
        @{ Id = 'ko_semi';  Cat = 'semi';  Label = '반도체';    Lang = 'ko'; Max = 8; Query = '미국 반도체 엔비디아 TSMC 브로드컴 마이크론 SOXL when:3d' },
        @{ Id = 'ko_ai';    Cat = 'ai';    Label = 'AI';        Lang = 'ko'; Max = 7; Query = '미국 AI 인공지능 데이터센터 빅테크 반도체 when:3d' },
        @{ Id = 'ko_bond';  Cat = 'bond';  Label = '채권·금리'; Lang = 'ko'; Max = 7; Query = '미국 국채 금리 10년물 연준 FOMC 파월 when:3d' },
        @{ Id = 'ko_macro'; Cat = 'macro'; Label = '거시·증시'; Lang = 'ko'; Max = 6; Query = '나스닥 CPI 관세 고용 미국 증시 반도체 when:3d' },
        @{ Id = 'en_semi';  Cat = 'semi';  Label = '반도체';    Lang = 'en'; Max = 6; Query = 'semiconductor NVIDIA TSMC AMD Broadcom SOXL when:2d' },
        @{ Id = 'en_ai';    Cat = 'ai';    Label = 'AI';        Lang = 'en'; Max = 5; Query = 'AI chip data center hyperscaler NVIDIA when:2d' },
        @{ Id = 'en_bond';  Cat = 'bond';  Label = '채권·금리'; Lang = 'en'; Max = 5; Query = 'US Treasury yield 10-year bond Fed rate FOMC when:2d' }
    )

    # Fetch all 7 RSS feeds simultaneously!
    $reqs = @()
    foreach ($f in $feeds) {
        $qEnc = [System.Uri]::EscapeDataString($f.Query)
        $url = if ($f.Lang -eq 'ko') {
            "https://news.google.com/rss/search?q=${qEnc}&hl=ko&gl=KR&ceid=KR:ko"
        } else {
            "https://news.google.com/rss/search?q=${qEnc}&hl=en-US&gl=US&ceid=US:en"
        }
        $reqs += @{ Id = $f.Id; Url = $url; Accept = 'application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.8'; TimeoutMs = 8000 }
    }
    $batch = Invoke-HttpGetBatchParallel -Requests $reqs -UserAgent $Shared.UserAgent -OverallTimeoutMs 9500

    $allItems = New-Object System.Collections.Generic.List[object]
    $seenTitles = New-Object System.Collections.Generic.HashSet[string]
    $warnings = New-Object System.Collections.Generic.List[string]
    $sourcesUsed = New-Object System.Collections.Generic.HashSet[string]

    foreach ($f in $feeds) {
        $r = $batch[$f.Id]
        try {
            if (-not $r -or -not $r.Ok -or -not $r.Text) { throw $(if ($r) { $r.Error } else { 'No response' }) }
            $fetched = Parse-RssFeedText -RawXml $r.Text -Category $f.Cat -CategoryLabel $f.Label -Lang $f.Lang -MaxItems $f.Max
            if ($fetched.Count -gt 0) { $null = $sourcesUsed.Add('Google News RSS') }
            foreach ($it in $fetched) {
                $normKey = ([regex]::Replace($it.title.ToLowerInvariant(), '[\s\p{P}]+', '')).Trim()
                if ($normKey.Length -gt 8 -and $seenTitles.Add($normKey)) { $allItems.Add($it) }
            }
        } catch {
            $warnings.Add("$($f.Label)($($f.Lang)): $($_.Exception.Message)")
        }
    }

    if ($allItems.Count -lt 6) {
        try {
            $yfRes = Invoke-HttpGetText -Url 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=SOXL,SOXX,NVDA,AMD,AVGO,TSM&region=US&lang=en-US' -UserAgent $Shared.UserAgent -Accept 'application/rss+xml,*/*' -TimeoutMs 7500
            $yfItems = Parse-RssFeedText -RawXml $yfRes.Text -Category 'semi' -CategoryLabel '반도체' -Lang 'en' -MaxItems 12
            if ($yfItems.Count -gt 0) { $null = $sourcesUsed.Add('Yahoo Finance RSS') }
            foreach ($it in $yfItems) {
                $normKey = ([regex]::Replace($it.title.ToLowerInvariant(), '[\s\p{P}]+', '')).Trim()
                if ($normKey.Length -gt 8 -and $seenTitles.Add($normKey)) { $allItems.Add($it) }
            }
        } catch {
            $warnings.Add("Yahoo RSS: $($_.Exception.Message)")
        }
    }

    if ($allItems.Count -eq 0) {
        if (Test-Path $newsFile) {
            return @{ Json = [System.IO.File]::ReadAllText($newsFile, [System.Text.Encoding]::UTF8); FromCache = $true }
        }
        $errPayload = [ordered]@{
            ok = $false; error = '반도체·AI·채권 뉴스를 가져올 수 없습니다. 네트워크 상태를 확인해 주세요.'
            warnings = $warnings; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'); items = @()
        }
        return @{ Json = ($errPayload | ConvertTo-Json -Depth 6 -Compress); FromCache = $false }
    }

    $sorted = @($allItems.ToArray() | Sort-Object -Property @{ Expression = { $_.pubUnix }; Descending = $true } | Select-Object -First 40)
    $posCnt = 0; $negCnt = 0; $neuCnt = 0
    foreach ($it in $sorted) {
        if ($it.sentiment -eq 'positive') { $posCnt++ }
        elseif ($it.sentiment -eq 'negative') { $negCnt++ }
        else { $neuCnt++ }
    }

    $payload = [ordered]@{
        ok = $true; fetchedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
        fetchedAtEpoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        refreshIntervalMinutes = 60; sources = @($sourcesUsed); warnings = $warnings
        summary = [ordered]@{ total = $sorted.Count; positive = $posCnt; negative = $negCnt; neutral = $neuCnt }
        items = $sorted
    }
    $jsonStr = $payload | ConvertTo-Json -Depth 8 -Compress
    $Shared.NewsFetchedAtUtc = $nowUtc
    $Shared.NewsJson = $jsonStr
    try {
        [System.Threading.Monitor]::Enter($Shared.FileLock)
        try {
            [System.IO.File]::WriteAllText($newsFile, $jsonStr, [System.Text.UTF8Encoding]::new($false))
        } finally {
            [System.Threading.Monitor]::Exit($Shared.FileLock)
        }
    } catch {}
    return @{ Json = $jsonStr; FromCache = $false }
}

function Parse-QueryString([string]$Query) {
    $map = @{}
    if (-not $Query) { return $map }
    $q = $Query.TrimStart('?')
    foreach ($pair in ($q -split '&')) {
        if (-not $pair) { continue }
        $kv = $pair -split '=', 2
        $k = [System.Uri]::UnescapeDataString($kv[0])
        $v = if ($kv.Count -gt 1) { [System.Uri]::UnescapeDataString($kv[1]) } else { '' }
        $map[$k] = $v
    }
    return $map
}

function Compress-GzipBytes([byte[]]$Bytes) {
    $ms = New-Object System.IO.MemoryStream
    try {
        $gz = New-Object System.IO.Compression.GZipStream($ms, [System.IO.Compression.CompressionLevel]::Fastest, $true)
        $gz.Write($Bytes, 0, $Bytes.Length)
        $gz.Close()
        return $ms.ToArray()
    } finally {
        $ms.Dispose()
    }
}

function Write-HttpResponse($Stream, [int]$StatusCode, [string]$StatusText, [string]$ContentType, [byte[]]$BodyBytes, [bool]$AllowGzip = $false, [bool]$HeadOnly = $false) {
    $outBytes = $BodyBytes
    $encHeader = ''
    $compressible = ($ContentType -match '^(text/|application/json|application/javascript|application/manifest|image/svg)')
    if ($AllowGzip -and $compressible -and $BodyBytes.Length -ge 1024) {
        try {
            $gz = Compress-GzipBytes -Bytes $BodyBytes
            if ($gz.Length -lt $BodyBytes.Length) {
                $outBytes = $gz
                $encHeader = "Content-Encoding: gzip`r`nVary: Accept-Encoding`r`n"
            }
        } catch {}
    }

    $headerText = "HTTP/1.1 $StatusCode $StatusText`r`n" +
                  "Content-Type: $ContentType`r`n" +
                  $encHeader +
                  "Content-Length: $($outBytes.Length)`r`n" +
                  "Cache-Control: no-store`r`n" +
                  "Access-Control-Allow-Origin: *`r`n" +
                  "Connection: close`r`n`r`n"
    $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headerText)
    $Stream.Write($headerBytes, 0, $headerBytes.Length)
    if (-not $HeadOnly -and $outBytes.Length -gt 0) {
        $Stream.Write($outBytes, 0, $outBytes.Length)
    }
    $Stream.Flush()
}
