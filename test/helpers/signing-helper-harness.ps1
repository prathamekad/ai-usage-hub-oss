param(
  [Parameter(Mandatory = $true)][string]$PfxPath,
  [Parameter(Mandatory = $true)][string]$SignToolPath,
  [Parameter(Mandatory = $true)][string]$TargetFile,
  [string]$TimestampServer,
  [Parameter(Mandatory = $true)][ValidateSet(
    'normal-signing-failure',
    'partial-import',
    'first-cleanup-fails',
    'multiple-cleanup-failures',
    'cleanup-presence-probe-fails',
    'pre-existing',
    'no-import',
    'stdin-round-trip'
  )][string]$Scenario,
  [Parameter(Mandatory = $true)][string]$LogPath,
  [string]$ExpectedDigest,
  [int]$ExpectedByteLength = -1
)

$ErrorActionPreference = 'Stop'
$fixedError = 'AI Usage Hub release signing failed.'
$coreScript = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'scripts\signing-helper-core.ps1'
. $coreScript

$script:events = New-Object System.Collections.Generic.List[string]
$script:fakeStore = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
$script:scenarioName = $Scenario
$script:importOccurred = $false
$script:a = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
$script:b = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
$script:c = 'CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC'
$script:unrelated = 'DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD'

if ($Scenario -eq 'pre-existing') { $null = $script:fakeStore.Add($script:a) }
if ($Scenario -eq 'no-import') { $null = $script:fakeStore.Add($script:unrelated) }

function Write-HarnessLog {
  $payload = [ordered]@{
    events = @($script:events)
    finalStore = @($script:fakeStore | Sort-Object)
  }
  $json = ConvertTo-Json $payload -Compress
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($LogPath, $json, $encoding)
}

$success = $false
try {
  $rawValue = Read-AiuhUtf8StandardInput
  if ($Scenario -eq 'stdin-round-trip') {
    $bytes = (New-Object System.Text.UTF8Encoding($false, $true)).GetBytes($rawValue)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $actualDigest = [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
    } finally {
      $sha.Dispose()
    }
    $success = $actualDigest -ceq $ExpectedDigest -and $bytes.Length -eq $ExpectedByteLength
  } else {
    $inspect = {
      [pscustomobject]@{
        SigningThumbprint = $script:a
        CandidateThumbprints = @($script:a, $script:b, $script:c)
      }
    }
    $isPresent = {
      param([string]$Thumbprint)
      $script:events.Add("present:$Thumbprint") | Out-Null
      if ($script:scenarioName -eq 'cleanup-presence-probe-fails' -and $script:importOccurred -and $Thumbprint -ceq $script:a) {
        throw 'synthetic cleanup discovery failure'
      }
      return $script:fakeStore.Contains($Thumbprint)
    }
    $import = {
      $script:events.Add('import') | Out-Null
      if ($script:scenarioName -eq 'partial-import') {
        $null = $script:fakeStore.Add($script:a)
        throw 'synthetic partial import failure'
      }
      if ($script:scenarioName -eq 'no-import') {
        throw 'synthetic import failure before store mutation'
      }
      foreach ($thumbprint in @($script:a, $script:b, $script:c)) {
        $null = $script:fakeStore.Add($thumbprint)
      }
      $script:importOccurred = $true
    }
    $remove = {
      param([string]$Thumbprint)
      $script:events.Add("remove:$Thumbprint") | Out-Null
      if ($script:scenarioName -eq 'first-cleanup-fails' -and $Thumbprint -ceq $script:a) {
        throw 'synthetic first cleanup failure'
      }
      if ($script:scenarioName -eq 'multiple-cleanup-failures' -and ($Thumbprint -ceq $script:a -or $Thumbprint -ceq $script:b)) {
        throw 'synthetic cleanup failure'
      }
      $null = $script:fakeStore.Remove($Thumbprint)
    }
    $sign = {
      $script:events.Add('sign') | Out-Null
      throw 'synthetic signing failure'
    }
    $verify = {
      $script:events.Add('verify') | Out-Null
    }

    $success = Invoke-AiuhTemporaryCertificateSigning `
      -InspectCertificate $inspect `
      -IsCertificatePresent $isPresent `
      -ImportCertificate $import `
      -RemoveCertificate $remove `
      -SignTarget $sign `
      -VerifyTarget $verify
  }
} catch {
  $success = $false
} finally {
  Write-HarnessLog
}

if (-not $success) {
  [Console]::Error.WriteLine($fixedError)
  exit 1
}
