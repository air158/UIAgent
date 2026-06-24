@echo off
REM Build UI-TARS Remote Computer Agent for Windows
REM Requires: Go 1.22+ (https://go.dev/dl/)

echo Building UI-TARS Remote Agent (Windows amd64)...
set GOOS=windows
set GOARCH=amd64
go build -ldflags="-s -w" -o "UI-TARS-Agent.exe" .

echo Done! Output: UI-TARS-Agent.exe
echo.
echo To cross-compile from macOS/Linux, run:
echo   GOOS=windows GOARCH=amd64 go build -ldflags="-s -w" -o UI-TARS-Agent.exe .
