$ErrorActionPreference = 'Stop'
$publicRoot = (Resolve-Path (Join-Path $PSScriptRoot 'public')).Path
$designRoot = (Resolve-Path (Join-Path $PSScriptRoot 'design-system')).Path
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add('http://127.0.0.1:4173/')
$listener.Start()
$url = 'http://127.0.0.1:4173/?local=1'
Write-Host "Local demo: $url"
Write-Host 'Keep this window open while using the demo. Press Ctrl+C to stop.'
Start-Process $url

try {
  while ($listener.IsListening) {
    $context = $listener.GetContext()
    try {
      $requestPath = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath)
      if ($requestPath.StartsWith('/api/')) {
        $context.Response.StatusCode = 404
        $context.Response.ContentType = 'application/json; charset=utf-8'
        $bytes = [Text.Encoding]::UTF8.GetBytes('{"error":"Local demo API must be opened with ?local=1"}')
        $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
      } else {
        if ($requestPath -eq '/') {
          $relativePath = 'index.html'
          $basePath = $publicRoot
        } elseif ($requestPath -eq '/admin') {
          $relativePath = 'admin.html'
          $basePath = $publicRoot
        } elseif ($requestPath.StartsWith('/design-system/')) {
          $relativePath = $requestPath.Substring('/design-system/'.Length)
          $basePath = $designRoot
        } else {
          $relativePath = $requestPath.TrimStart('/')
          $basePath = $publicRoot
        }

        $filePath = [IO.Path]::GetFullPath((Join-Path $basePath $relativePath))
        $basePrefix = $basePath.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
        if (-not $filePath.StartsWith($basePrefix, [StringComparison]::OrdinalIgnoreCase) -or
            -not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
          $context.Response.StatusCode = 404
          $bytes = [Text.Encoding]::UTF8.GetBytes('Not found')
          $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
          $contentTypes = @{
            '.html' = 'text/html; charset=utf-8'
            '.js' = 'text/javascript; charset=utf-8'
            '.css' = 'text/css; charset=utf-8'
            '.svg' = 'image/svg+xml'
            '.png' = 'image/png'
          }
          $extension = [IO.Path]::GetExtension($filePath).ToLowerInvariant()
          if ($contentTypes.ContainsKey($extension)) {
            $context.Response.ContentType = $contentTypes[$extension]
          }
          $bytes = [IO.File]::ReadAllBytes($filePath)
          $context.Response.ContentLength64 = $bytes.Length
          $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        }
      }
      $context.Response.Close()
    } catch {
      try {
        $context.Response.StatusCode = 500
        $context.Response.Close()
      } catch {
        Write-Warning $_
      }
    }
  }
} finally {
  $listener.Stop()
  $listener.Close()
}
