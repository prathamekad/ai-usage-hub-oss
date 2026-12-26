param(
  [Parameter(Mandatory = $true)][string]$PfxPath,
  [Parameter(Mandatory = $true)][string]$SignToolPath,
  [Parameter(Mandatory = $true)][string]$TargetFile,
  [string]$TimestampServer
)

$ErrorActionPreference = 'Stop'
$fixedError = 'AI Usage Hub release signing failed.'
$coreScript = Join-Path $PSScriptRoot 'signing-helper-core.ps1'
$success = $false
$rawPassword = $null

try {
  . $coreScript

  if (-not (Test-Path -LiteralPath $PfxPath -PathType Leaf)) { throw $fixedError }
  if (-not (Test-Path -LiteralPath $SignToolPath -PathType Leaf)) { throw $fixedError }
  if (-not (Test-Path -LiteralPath $TargetFile -PathType Leaf)) { throw $fixedError }

  # Read the redirected stream as bytes, then decode with strict UTF-8. This is
  # independent of Windows PowerShell's legacy console input encoding and adds,
  # trims, or normalizes nothing.
  $rawPassword = Read-AiuhUtf8StandardInput
  if ([string]::IsNullOrEmpty($rawPassword) -or $rawPassword.IndexOfAny([char[]]@("`r", "`n", [char]0)) -ge 0) {
    throw $fixedError
  }
  $securePassword = ConvertTo-SecureString -String $rawPassword -AsPlainText -Force

  $inspectCertificate = {
    $ephemeral = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2Collection
    try {
      $flags = [System.Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
      # X509Certificate2Collection.Import on Windows PowerShell/.NET Framework
      # accepts a String password, not SecureString. Keep the exact stdin value
      # in memory only for this preflight call; Import-PfxCertificate below uses
      # the SecureString overload.
      $ephemeral.Import($PfxPath, $rawPassword, $flags)
      $codeSigningOid = '1.3.6.1.5.5.7.3.3'
      $candidates = @(
        $ephemeral | Where-Object {
          $_.HasPrivateKey -and @($_.Extensions | Where-Object {
            $_ -is [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] -and
            @($_.EnhancedKeyUsages | Where-Object { $_.Value -eq $codeSigningOid }).Count -gt 0
          }).Count -gt 0
        }
      )
      if ($candidates.Count -ne 1) { throw $fixedError }
      [pscustomobject]@{
        SigningThumbprint = $candidates[0].Thumbprint
        CandidateThumbprints = @($ephemeral | ForEach-Object { $_.Thumbprint })
      }
    } finally {
      foreach ($certificate in $ephemeral) { $certificate.Dispose() }
    }
  }.GetNewClosure()

  $isCertificatePresent = {
    param([string]$Thumbprint)
    return Test-Path -LiteralPath "Cert:\CurrentUser\My\$Thumbprint" -PathType Leaf
  }.GetNewClosure()

  $importCertificate = {
    $importParameters = @{
      FilePath = $PfxPath
      CertStoreLocation = 'Cert:\CurrentUser\My'
      Password = $securePassword
      Exportable = $false
    }
    $null = Import-PfxCertificate @importParameters
  }.GetNewClosure()

  $removeCertificate = {
    param([string]$Thumbprint)
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$Thumbprint" -DeleteKey -Force -ErrorAction Stop
  }.GetNewClosure()

  $signTarget = {
    param([string]$Thumbprint)
    $signArgs = @('sign', '/s', 'My', '/sha1', $Thumbprint, '/fd', 'SHA256')
    if (-not [string]::IsNullOrEmpty($TimestampServer)) {
      $signArgs += @('/tr', $TimestampServer, '/td', 'SHA256')
    }
    $signArgs += $TargetFile
    $null = & $SignToolPath @signArgs 2>&1
    if ($LASTEXITCODE -ne 0) { throw $fixedError }
  }.GetNewClosure()

  $verifyTarget = {
    $null = & $SignToolPath verify /pa /all $TargetFile 2>&1
    if ($LASTEXITCODE -ne 0) { throw $fixedError }
  }.GetNewClosure()

  $success = Invoke-AiuhTemporaryCertificateSigning `
    -InspectCertificate $inspectCertificate `
    -IsCertificatePresent $isCertificatePresent `
    -ImportCertificate $importCertificate `
    -RemoveCertificate $removeCertificate `
    -SignTarget $signTarget `
    -VerifyTarget $verifyTarget
} catch {
  $success = $false
} finally {
  $rawPassword = $null
}

if (-not $success) {
  [Console]::Error.WriteLine($fixedError)
  exit 1
}

[Console]::Out.WriteLine('signed and verified')