$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
    $null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
    $null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]
    $null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $null = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
    $null = [Windows.UI.Colors, Windows.UI, ContentType=WindowsRuntime]

    $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetParameters().Length -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    function Wait-Operation($operation, $type) {
        $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
        $task.GetAwaiter().GetResult()
    }
    $file = Wait-Operation ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:WORKBENCH_DOCUMENT_INPUT)) ([Windows.Storage.StorageFile])
    $document = Wait-Operation ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
    $count = [Math]::Min([int]$document.PageCount, [int]$env:WORKBENCH_DOCUMENT_PAGES)
    for ($index = 0; $index -lt $count; $index++) {
        $page = $document.GetPage($index)
        $memory = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
        try {
            # PDF page sizes are reported in 96-DPI DIPs. Use the existing 144-DPI export scale.
            $width = [Math]::Ceiling($page.Size.Width * 1.5)
            $height = [Math]::Ceiling($page.Size.Height * 1.5)
            if ($width -le 0 -or $height -le 0 -or $width -gt 30000 -or $height -gt 30000 -or $width * $height -gt 40000000) {
                throw 'PDF page dimensions exceed the export limit'
            }
            $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
            $options.DestinationWidth = [uint32]$width
            $options.DestinationHeight = [uint32]$height
            $options.BitmapEncoderId = [Windows.Graphics.Imaging.BitmapEncoder]::PngEncoderId
            $options.BackgroundColor = [Windows.UI.Colors]::White
            $options.IsIgnoringHighContrast = $true
            $action = $page.RenderToStreamAsync($memory, $options)
            $null = [System.WindowsRuntimeSystemExtensions]::AsTask($action).GetAwaiter().GetResult()
            $memory.Seek(0)
            $reader = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($memory)
            try {
                $path = Join-Path $env:WORKBENCH_DOCUMENT_OUTPUT "$($index + 1).png"
                $fileStream = [System.IO.File]::Open($path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
                try { $reader.CopyTo($fileStream) } finally { $fileStream.Dispose() }
            } finally { $reader.Dispose() }
        } finally {
            $memory.Dispose()
            $page.Dispose()
        }
    }
    [Console]::WriteLine($count)
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
