$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$application = $env:WORKBENCH_DOCUMENT_APP
$inputPath = $env:WORKBENCH_DOCUMENT_INPUT
$pdf = $env:WORKBENCH_DOCUMENT_OUTPUT
$office = $null
$document = $null
$security = $null
try {
    switch ($application) {
        'PowerPoint' {
            $office = New-Object -ComObject PowerPoint.Application
            $security = $office.AutomationSecurity
            try {
                $office.AutomationSecurity = 3
                $document = $office.Presentations.Open($inputPath, -1, 0, 0)
            } finally { $office.AutomationSecurity = $security }
            $document.SaveCopyAs($pdf, 32)
        }
        'Word' {
            $office = New-Object -ComObject Word.Application
            $security = $office.AutomationSecurity
            try {
                $office.AutomationSecurity = 3
                $document = $office.Documents.Open($inputPath, $false, $true, $false)
            } finally { $office.AutomationSecurity = $security }
            $document.ExportAsFixedFormat($pdf, 17)
        }
        default { throw 'Unsupported Office application' }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    if ($null -ne $document) {
        if ($application -eq 'Word') { $document.Close(0) } else { $document.Close() }
    }
}
