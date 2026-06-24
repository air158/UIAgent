package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	_ "embed"
	"unsafe"

	"github.com/getlantern/systray"
	"github.com/kbinani/screenshot"
	"golang.org/x/sys/windows"
)

var user32 = windows.NewLazySystemDLL("user32.dll")
var procSendInput = user32.NewProc("SendInput")

const (
	INPUT_MOUSE           = 0
	INPUT_KEYBOARD        = 1
	MOUSEEVENTF_MOVE      = 0x0001
	MOUSEEVENTF_LEFTDOWN  = 0x0002
	MOUSEEVENTF_LEFTUP    = 0x0004
	MOUSEEVENTF_RIGHTDOWN = 0x0008
	MOUSEEVENTF_RIGHTUP   = 0x0010
	MOUSEEVENTF_MIDDLEDOWN = 0x0020
	MOUSEEVENTF_MIDDLEUP  = 0x0040
	MOUSEEVENTF_WHEEL     = 0x0800
	MOUSEEVENTF_ABSOLUTE  = 0x8000
	MOUSEEVENTF_VIRTUALDESK = 0x4000

	KEYEVENTF_KEYDOWN = 0x0000
	KEYEVENTF_KEYUP   = 0x0002
)

func sendMouseRaw(type_, flags uint32, dx, dy int32, data uint32) {
	// INPUT struct layout (64-bit):
	//   offset 0: type (4 bytes)
	//   offset 4: padding (4 bytes)
	//   offset 8: MOUSEINPUT union
	//     dx (4), dy (4), mouseData (4), dwFlags (4), time (4), dwExtraInfo (8)
	//   total: 40 bytes
	buf := make([]byte, 40)
	binary.LittleEndian.PutUint32(buf[0:4], type_)
	binary.LittleEndian.PutUint32(buf[8:12], uint32(dx))
	binary.LittleEndian.PutUint32(buf[12:16], uint32(dy))
	binary.LittleEndian.PutUint32(buf[16:20], data)
	binary.LittleEndian.PutUint32(buf[20:24], flags)
	// time (zeroed), dwExtraInfo (zeroed)
	procSendInput.Call(1, uintptr(unsafe.Pointer(&buf[0])), 40)
}

func sendKeyboardRaw(vk uint16, flags uint32) {
	// KEYBDINPUT layout within INPUT union:
	//   offset 8: wVk (2), wScan (2), dwFlags (4), time (4), dwExtraInfo (8)
	buf := make([]byte, 40)
	binary.LittleEndian.PutUint32(buf[0:4], INPUT_KEYBOARD)
	binary.LittleEndian.PutUint16(buf[8:10], vk)
	binary.LittleEndian.PutUint32(buf[12:16], flags)
	procSendInput.Call(1, uintptr(unsafe.Pointer(&buf[0])), 40)
}

func absMove(x, y int) {
	w, h := screenSize()
	sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE|MOUSEEVENTF_VIRTUALDESK|MOUSEEVENTF_MOVE,
		int32(x*65535/w), int32(y*65535/h), 0)
}

func screenSize() (int, int) {
	n := screenshot.NumActiveDisplays()
	w, h := 0, 0
	for i := 0; i < n; i++ {
		b := screenshot.GetDisplayBounds(i)
		if b.Max.X > w {
			w = b.Max.X
		}
		if b.Max.Y > h {
			h = b.Max.Y
		}
	}
	if w == 0 {
		w = 1920
	}
	if h == 0 {
		h = 1080
	}
	return w, h
}

var namedKeys = map[string]uint16{
	"return": 0x0D, "enter": 0x0D, "backspace": 0x08, "delete": 0x2E,
	"tab": 0x09, "escape": 0x1B, "esc": 0x1B,
	"up": 0x26, "down": 0x28, "left": 0x25, "right": 0x27,
	"space": 0x20, "home": 0x24, "end": 0x23,
	"pageup": 0x21, "pagedown": 0x22, "page_up": 0x21, "page_down": 0x22,
	"ctrl": 0x11, "control": 0x11, "shift": 0x10, "alt": 0x12,
	"win": 0x5B, "meta": 0x5B, "command": 0x5B, "cmd": 0x5B,
	"capslock": 0x14, "prtsc": 0x2C, "printscreen": 0x2C,
	"f1": 0x70, "f2": 0x71, "f3": 0x72, "f4": 0x73,
	"f5": 0x74, "f6": 0x75, "f7": 0x76, "f8": 0x77,
	"f9": 0x78, "f10": 0x79, "f11": 0x7A, "f12": 0x7B,
}

func charVK(ch rune) (uint16, bool) {
	if ch >= 'a' && ch <= 'z' {
		return uint16(0x41 + ch - 'a'), true
	}
	if ch >= 'A' && ch <= 'Z' {
		return uint16(0x41 + ch - 'A'), true
	}
	if ch >= '0' && ch <= '9' {
		return uint16(0x30 + ch - '0'), true
	}
	m := map[rune]uint16{
		'`': 0xC0, '~': 0xC0, '-': 0xBD, '_': 0xBD, '=': 0xBB, '+': 0xBB,
		'[': 0xDB, '{': 0xDB, ']': 0xDD, '}': 0xDD, '\\': 0xDC, '|': 0xDC,
		';': 0xBA, ':': 0xBA, '\'': 0xDE, '"': 0xDE, ',': 0xBC, '<': 0xBC,
		'.': 0xBE, '>': 0xBE, '/': 0xBF, '?': 0xBF,
		' ': 0x20, '\n': 0x0D, '\r': 0x0D, '\t': 0x09,
	}
	if v, ok := m[ch]; ok {
		return v, true
	}
	return 0, false
}

func needShift(ch rune) bool {
	return strings.ContainsRune("~!@#$%^&*()_+{}|:\"<>?", ch) || (ch >= 'A' && ch <= 'Z')
}

func typeText(text string) {
	for _, ch := range text {
		vk, ok := charVK(ch)
		if !ok {
			continue
		}
		if needShift(ch) {
			sendKeyboardRaw(0x10, KEYEVENTF_KEYDOWN)
		}
		sendKeyboardRaw(vk, KEYEVENTF_KEYDOWN)
		time.Sleep(10 * time.Millisecond)
		sendKeyboardRaw(vk, KEYEVENTF_KEYUP)
		if needShift(ch) {
			sendKeyboardRaw(0x10, KEYEVENTF_KEYUP)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func pressKey(key string) {
	key = strings.ToLower(strings.TrimSpace(key))
	if vk, ok := namedKeys[key]; ok {
		sendKeyboardRaw(vk, KEYEVENTF_KEYDOWN)
		time.Sleep(30 * time.Millisecond)
		sendKeyboardRaw(vk, KEYEVENTF_KEYUP)
		return
	}
	if len(key) == 1 {
		r := rune(key[0])
		if vk, ok := charVK(r); ok {
			if needShift(r) {
				sendKeyboardRaw(0x10, KEYEVENTF_KEYDOWN)
			}
			sendKeyboardRaw(vk, KEYEVENTF_KEYDOWN)
			time.Sleep(30 * time.Millisecond)
			sendKeyboardRaw(vk, KEYEVENTF_KEYUP)
			if needShift(r) {
				sendKeyboardRaw(0x10, KEYEVENTF_KEYUP)
			}
		}
	}
}

func pressHotkey(key string) {
	parts := strings.FieldsFunc(key, func(r rune) bool { return r == '+' || r == ' ' })
	if len(parts) == 0 {
		return
	}
	var vks []uint16
	for _, p := range parts {
		if vk, ok := namedKeys[strings.ToLower(p)]; ok {
			vks = append(vks, vk)
		}
	}
	if len(vks) == 0 {
		pressKey(key)
		return
	}
	for _, vk := range vks {
		sendKeyboardRaw(vk, KEYEVENTF_KEYDOWN)
	}
	time.Sleep(20 * time.Millisecond)
	for i := len(vks) - 1; i >= 0; i-- {
		sendKeyboardRaw(vks[i], KEYEVENTF_KEYUP)
	}
}

func captureScreen() (string, error) {
	n := screenshot.NumActiveDisplays()
	if n == 0 {
		return "", fmt.Errorf("no display found")
	}
	var all image.Rectangle
	for i := 0; i < n; i++ {
		b := screenshot.GetDisplayBounds(i)
		if i == 0 {
			all = b
		} else {
			all = all.Union(b)
		}
	}
	img, err := screenshot.Capture(all.Min.X, all.Min.Y, all.Dx(), all.Dy())
	if err != nil {
		return "", err
	}
	var buf strings.Builder
	b64 := base64.NewEncoder(base64.StdEncoding, &buf)
	png.Encode(b64, img)
	b64.Close()
	return buf.String(), nil
}

// --- HTTP ---

func jsonResp(w http.ResponseWriter, v interface{}) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func handleScreenSize(w http.ResponseWriter, r *http.Request) {
	w2, h2 := screenSize()
	jsonResp(w, map[string]int{"width": w2, "height": h2})
}
func handleScreenshot(w http.ResponseWriter, r *http.Request) {
	b64, err := captureScreen()
	if err != nil {
		http.Error(w, err.Error(), 500)
		return
	}
	jsonResp(w, map[string]string{"base64": b64})
}
func handleMove(w http.ResponseWriter, r *http.Request) {
	var req struct{ X, Y int }
	json.NewDecoder(r.Body).Decode(&req)
	absMove(req.X, req.Y)
	w.WriteHeader(204)
}
func handleClick(w http.ResponseWriter, r *http.Request) {
	var req struct{ X, Y int; Button string }
	json.NewDecoder(r.Body).Decode(&req)
	absMove(req.X, req.Y)
	time.Sleep(20 * time.Millisecond)
	switch strings.ToLower(req.Button) {
	case "left", "single", "":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, 0, 0, 0)
		time.Sleep(15 * time.Millisecond)
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTUP, 0, 0, 0)
	case "doubleleft", "double":
		for i := 0; i < 2; i++ {
			sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, 0, 0, 0)
			time.Sleep(15 * time.Millisecond)
			sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTUP, 0, 0, 0)
			time.Sleep(50 * time.Millisecond)
		}
	case "right":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_RIGHTDOWN, 0, 0, 0)
		time.Sleep(15 * time.Millisecond)
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_RIGHTUP, 0, 0, 0)
	case "middle":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_MIDDLEDOWN, 0, 0, 0)
		time.Sleep(15 * time.Millisecond)
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_MIDDLEUP, 0, 0, 0)
	}
	w.WriteHeader(204)
}
func handleDrag(w http.ResponseWriter, r *http.Request) {
	var req struct{ SourceX, SourceY, TargetX, TargetY int }
	json.NewDecoder(r.Body).Decode(&req)
	absMove(req.SourceX, req.SourceY)
	time.Sleep(30 * time.Millisecond)
	sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, 0, 0, 0)
	time.Sleep(30 * time.Millisecond)
	absMove(req.TargetX, req.TargetY)
	time.Sleep(30 * time.Millisecond)
	sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_LEFTUP, 0, 0, 0)
	w.WriteHeader(204)
}
func handleScroll(w http.ResponseWriter, r *http.Request) {
	var req struct{ X, Y int; Direction string }
	json.NewDecoder(r.Body).Decode(&req)
	absMove(req.X, req.Y)
	time.Sleep(20 * time.Millisecond)
	a := int32(120 * 5)
	switch strings.ToLower(req.Direction) {
	case "down":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_WHEEL, 0, 0, uint32(-a))
	case "up":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_WHEEL, 0, 0, uint32(a))
	case "left":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_WHEEL, 0, 0, uint32(a<<16))
	case "right":
		sendMouseRaw(INPUT_MOUSE, MOUSEEVENTF_WHEEL, 0, 0, uint32((-a)<<16))
	}
	w.WriteHeader(204)
}
func handleType(w http.ResponseWriter, r *http.Request) {
	var req struct{ Text string }
	json.NewDecoder(r.Body).Decode(&req)
	typeText(req.Text)
	w.WriteHeader(204)
}
func handleHotkey(w http.ResponseWriter, r *http.Request) {
	var req struct{ Key string }
	json.NewDecoder(r.Body).Decode(&req)
	pressHotkey(req.Key)
	w.WriteHeader(204)
}
func handleHealth(w http.ResponseWriter, r *http.Request) {
	fmt.Fprint(w, "ok")
}

func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == "OPTIONS" {
			w.WriteHeader(204)
			return
		}
		next.ServeHTTP(w, r)
	})
}

//go:embed cloudflared.exe
var cloudflaredBin []byte

// --- cloudflared tunnel ---

func startTunnel(port string, stop <-chan struct{}) string {
	binDir := filepath.Join(os.TempDir(), "ui-tars-agent")
	os.MkdirAll(binDir, 0755)
	binPath := filepath.Join(binDir, "cloudflared.exe")

	if _, err := os.Stat(binPath); os.IsNotExist(err) {
		fmt.Println("Extracting cloudflared...")
		if err := os.WriteFile(binPath, cloudflaredBin, 0755); err != nil {
			fmt.Println("Extract cloudflared failed:", err)
			fmt.Println("Running without tunnel (LAN only).")
			return ""
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	cmd := exec.CommandContext(ctx, binPath, "tunnel", "--url", "http://localhost:"+port)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		fmt.Println("Tunnel error:", err)
		return ""
	}
	cmd.Stderr = cmd.Stdout

	if err := cmd.Start(); err != nil {
		fmt.Println("Start cloudflared error:", err)
		return ""
	}

	go func() {
		<-stop
		cancel()
		cmd.Process.Kill()
	}()

	urlCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			line := scanner.Text()
			fmt.Println("[cloudflared]", line)
			if strings.Contains(line, "trycloudflare.com") {
				for _, word := range strings.Fields(line) {
					w := strings.TrimSpace(word)
					if strings.Contains(w, "trycloudflare.com") {
						urlCh <- w
						return
					}
				}
			}
		}
	}()

	select {
	case url := <-urlCh:
		return url
	case <-time.After(30 * time.Second):
		fmt.Println("Timed out waiting for tunnel URL (running LAN only)")
		cancel()
		cmd.Wait()
		return ""
	}
}

// --- tray ---

func getLocalIP() string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	for _, a := range addrs {
		if ip, ok := a.(*net.IPNet); ok && !ip.IP.IsLoopback() {
			if ip.IP.To4() != nil {
				return ip.IP.String()
			}
		}
	}
	return ""
}

func main() {
	port := "5800"
	if len(os.Args) > 1 {
		port = os.Args[1]
	}
	if _, err := strconv.Atoi(port); err != nil {
		fmt.Fprintf(os.Stderr, "Usage: remote-agent [port]\n")
		os.Exit(1)
	}

	// HTTP server
	mux := http.NewServeMux()
	mux.HandleFunc("GET /screen-size", handleScreenSize)
	mux.HandleFunc("GET /screenshot", handleScreenshot)
	mux.HandleFunc("GET /health", handleHealth)
	mux.HandleFunc("POST /move", handleMove)
	mux.HandleFunc("POST /click", handleClick)
	mux.HandleFunc("POST /drag", handleDrag)
	mux.HandleFunc("POST /scroll", handleScroll)
	mux.HandleFunc("POST /type", handleType)
	mux.HandleFunc("POST /hotkey", handleHotkey)

	server := &http.Server{Addr: "0.0.0.0:" + port, Handler: cors(mux)}
	go server.ListenAndServe()
	fmt.Println("Local server: http://0.0.0.0:" + port)

	// Start cloudflared tunnel
	stopTunnel := make(chan struct{})
	tunnelURL := startTunnel(port, stopTunnel)

	if tunnelURL != "" {
		fmt.Println("═══════════════════════════════════════════")
		fmt.Println("  Public URL (send this to the controller):")
		fmt.Println("  " + tunnelURL)
		fmt.Println("═══════════════════════════════════════════")
	}

	// System tray
	go systray.Run(
		func() {
			systray.SetTitle("UI-TARS Agent")
			systray.SetTooltip("UI-TARS Remote Agent")

			systray.AddMenuItem("Status: Running", "").Disable()
			ip := getLocalIP()
			if ip != "" {
				systray.AddMenuItem("LAN: http://"+ip+":"+port, "").Disable()
			}
			if tunnelURL != "" {
				systray.AddMenuItem("Public: "+tunnelURL, "").Disable()
			}
			systray.AddSeparator()
			mQuit := systray.AddMenuItem("Quit", "Stop")
			<-mQuit.ClickedCh
			systray.Quit()
		},
		func() {},
	)

	server.Close()
	close(stopTunnel)
}
