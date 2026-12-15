# Swaps a staged Deck build in and starts it. Run by Deck itself (from a temp copy) when you click
# "Update ready · Restart": waits for every Deck.exe from the install folder to exit, mirrors <install>.next
# over <install>, removes the staged copy and starts Deck again. The terminal host keeps the sessions alive.
param([string]$Exe, [string]$Dest, [string]$Next, [switch]$NoStart, [int]$WaitSeconds = 30)
$ErrorActionPreference = 'SilentlyContinue'
$until = (Get-Date).AddSeconds($WaitSeconds)
while ((Get-Process | Where-Object { $_.Path -eq $Exe }) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
Remove-Item -LiteralPath (Join-Path $Next 'READY') -Force
robocopy $Next $Dest /MIR /R:10 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -lt 8) { Remove-Item -LiteralPath $Next -Recurse -Force }
if (-not $NoStart) { Start-Process -FilePath $Exe -WorkingDirectory $Dest }
