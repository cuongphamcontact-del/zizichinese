# =====================================================================
# ZiZi Chinese: chạy toàn bộ trên PC Windows bằng Docker Desktop
# Mở PowerShell trong thư mục selfhost rồi chạy:
#   powershell -ExecutionPolicy Bypass -File .\setup-windows.ps1
# Xong thì mở trình duyệt: http://localhost:8080   (quản trị: http://localhost:8080/quantri)
# =====================================================================
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot

function Say($m) { Write-Host "`n==> $m" -ForegroundColor Green }

# 1) Docker Desktop đang chạy chưa?
try { docker info *> $null } catch { }
if ($LASTEXITCODE -ne 0) {
  Write-Host "Chưa thấy Docker. Cài Docker Desktop: https://www.docker.com/products/docker-desktop/ , mở nó lên rồi chạy lại script." -ForegroundColor Red
  exit 1
}

# 2) Tạo .env lần đầu (mật khẩu ngẫu nhiên, cổng 8080 để xem được bằng trình duyệt)
if (-not (Test-Path .env)) {
  Say "Tạo file .env"
  function Rand([int]$n) { $b = New-Object byte[] $n; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b | ForEach-Object { $_.ToString("x2") }) -join "" }
  $c = Get-Content .env.example -Encoding UTF8
  $c = $c -replace '^POSTGRES_PASSWORD=.*', ("POSTGRES_PASSWORD=" + (Rand 24))
  $c = $c -replace '^AUTHENTICATOR_PASSWORD=.*', ("AUTHENTICATOR_PASSWORD=" + (Rand 24))
  $c = $c -replace '^JWT_SECRET=.*', ("JWT_SECRET=" + (Rand 32))
  $c = $c -replace '^SITE_URL=.*', "SITE_URL=http://localhost:8080"
  $c = $c -replace '^HOST_PORT=.*', "HOST_PORT=8080"
  [IO.File]::WriteAllLines((Join-Path $PWD ".env"), $c, (New-Object Text.UTF8Encoding $false))
  Write-Host "   Đã tạo .env. Muốn gửi email/nhận SePay thật thì mở .env điền SEPAY_WEBHOOK_API_KEY, RESEND_API_KEY rồi chạy lại."
}

# 3) Build + chạy
Say "Build và khởi động (lần đầu mất vài phút)"
docker compose up -d --build
if ($LASTEXITCODE -ne 0) { Write-Host "docker compose lỗi, xem thông báo ở trên." -ForegroundColor Red; exit 1 }

# 4) Kiểm tra
$port = ((Get-Content .env | Where-Object { $_ -match '^HOST_PORT=' }) -replace 'HOST_PORT=', '').Trim()
if (-not $port) { $port = "6000" }
Say "Kiểm tra http://localhost:$port"
for ($i = 0; $i -lt 40; $i++) {
  try {
    $h = Invoke-RestMethod "http://localhost:$port/api/health" -TimeoutSec 3
    if ($h.ok) {
      Say "XONG. Mở trình duyệt: http://localhost:$port   ·   Quản trị: http://localhost:$port/quantri"
      exit 0
    }
  } catch { }
  Start-Sleep 3
}
docker compose ps
docker compose logs --tail 60 app
Write-Host "App chưa chạy được sau 2 phút, gửi phần log ở trên cho Claude." -ForegroundColor Red
exit 1
