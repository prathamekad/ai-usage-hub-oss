function Read-AiuhUtf8StandardInput {
  $standardInput = [Console]::OpenStandardInput()
  $buffer = New-Object System.IO.MemoryStream
  try {
    $standardInput.CopyTo($buffer)
    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    return $strictUtf8.GetString($buffer.ToArray())
  } finally {
    $buffer.Dispose()
  }
}

function ConvertTo-AiuhCandidateThumbprints {
  param([object[]]$Values)

  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
  $normalized = New-Object System.Collections.Generic.List[string]
  foreach ($value in @($Values)) {
    if ($null -eq $value) { throw 'invalid certificate identity' }
    $thumbprint = ([string]$value).Trim().ToUpperInvariant()
    if ($thumbprint -notmatch '^[0-9A-F]{40}$') { throw 'invalid certificate identity' }
    if ($seen.Add($thumbprint)) { $normalized.Add($thumbprint) }
  }
  return @($normalized)
}

function Invoke-AiuhTemporaryCertificateSigning {
  param(
    [Parameter(Mandatory = $true)][scriptblock]$InspectCertificate,
    [Parameter(Mandatory = $true)][scriptblock]$IsCertificatePresent,
    [Parameter(Mandatory = $true)][scriptblock]$ImportCertificate,
    [Parameter(Mandatory = $true)][scriptblock]$RemoveCertificate,
    [Parameter(Mandatory = $true)][scriptblock]$SignTarget,
    [Parameter(Mandatory = $true)][scriptblock]$VerifyTarget
  )

  $operationFailed = $false
  $signingCompleted = $false
  $importAttempted = $false
  $candidateThumbprints = @()
  $absentBeforeImport = @()
  $signingThumbprint = $null

  try {
    $inspection = & $InspectCertificate
    if ($null -eq $inspection) { throw 'certificate inspection failed' }

    $candidateThumbprints = @(ConvertTo-AiuhCandidateThumbprints @($inspection.CandidateThumbprints))
    if ($candidateThumbprints.Count -eq 0) { throw 'certificate inspection failed' }

    $signingValues = @(ConvertTo-AiuhCandidateThumbprints @($inspection.SigningThumbprint))
    if ($signingValues.Count -ne 1 -or $candidateThumbprints -notcontains $signingValues[0]) {
      throw 'certificate inspection failed'
    }
    $signingThumbprint = $signingValues[0]

    $preExistingCandidate = $false
    $precheckFailed = $false
    foreach ($candidateThumbprint in $candidateThumbprints) {
      try {
        if ([bool](& $IsCertificatePresent $candidateThumbprint)) {
          $preExistingCandidate = $true
        } else {
          $absentBeforeImport += $candidateThumbprint
        }
      } catch {
        $precheckFailed = $true
      }
    }
    if ($precheckFailed -or $preExistingCandidate) { throw 'certificate precheck failed' }

    $importAttempted = $true
    $null = & $ImportCertificate
    if (-not [bool](& $IsCertificatePresent $signingThumbprint)) { throw 'certificate import failed' }

    $null = & $SignTarget $signingThumbprint
    $null = & $VerifyTarget
    $signingCompleted = $true
  } catch {
    $operationFailed = $true
  } finally {
    if ($importAttempted) {
      foreach ($candidateThumbprint in $absentBeforeImport) {
        $presentAfterImport = $false
        $removalRequired = $false
        try {
          $presentAfterImport = [bool](& $IsCertificatePresent $candidateThumbprint)
          $removalRequired = $presentAfterImport
        } catch {
          $operationFailed = $true
          # The identity was proven absent before import. If discovery itself
          # fails after import started, attempt removal anyway so one provider
          # failure cannot strand a partially imported private key.
          $removalRequired = $true
        }

        if ($removalRequired) {
          try {
            $null = & $RemoveCertificate $candidateThumbprint
          } catch {
            $operationFailed = $true
          }
        }
      }
    }
  }

  return $signingCompleted -and -not $operationFailed
}
