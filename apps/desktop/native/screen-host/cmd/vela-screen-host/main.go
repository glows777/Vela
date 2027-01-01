package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"os/signal"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/control"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/host"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/permissions"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/privacy"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/vdisplay"
)

const ipcTokenEnvVar = "VELA_SCREEN_IPC_TOKEN"

func needsMainOSThread(args []string) bool {
	if len(args) > 1 {
		switch args[1] {
		case privacy.HelperArg:
			return true
		case vdisplay.HelperArg, vdisplay.ProbeArg, "--version", "-version", "--probe-permissions", "-probe-permissions":
			return false
		}
	}
	return runtime.GOOS == "darwin"
}

func init() {
	// Pin the initial OS main thread (M0) before Go's runtime.main unlocks it prior
	// to calling main.main(). Required for AppKit NSPanel / CFRunLoopGetMain()
	// CGEventTap inside `--privacy-curtain-helper` AND for pumping the main
	// CFRunLoop in `vela-screen-host` so CoreGraphics/ScreenCaptureKit display
	// table updates (such as newly created CGVirtualDisplay) propagate live.
	if needsMainOSThread(os.Args) {
		runtime.LockOSThread()
	}
}

type versionOutput struct {
	Version  string   `json:"version"`
	Platform string   `json:"platform"`
	Arch     string   `json:"arch"`
	Codecs   []string `json:"codecs"`
}

func validateLoopbackAddr(addr string) error {
	hostStr, portStr, err := net.SplitHostPort(addr)
	if err != nil || portStr == "" {
		return fmt.Errorf("invalid --addr %q: expected host:port", addr)
	}
	if strings.EqualFold(hostStr, "localhost") {
		return nil
	}
	ip := net.ParseIP(hostStr)
	if ip == nil || !ip.IsLoopback() {
		return fmt.Errorf("refusing non-loopback --addr host %q (only 127.0.0.1, ::1, or localhost allowed)", hostStr)
	}
	return nil
}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case vdisplay.HelperArg:
			os.Exit(vdisplay.RunHelperMain(os.Args[2:], os.Stdin, os.Stdout))
		case vdisplay.ProbeArg:
			os.Exit(vdisplay.RunProbeMain(os.Stdout))
		case privacy.HelperArg:
			os.Exit(privacy.RunHelperMain(os.Args[2:], os.Stdin, os.Stdout))
		}
	}

	showVersion := flag.Bool("version", false, "Print version metadata JSON and exit")
	probePerms := flag.Bool("probe-permissions", false, "Probe macOS TCC permissions non-blockingly and exit")
	socketPath := flag.String("socket", "", "Unix domain socket path for supervisor IPC")
	tcpAddr := flag.String("addr", "", "Loopback TCP address (host:port) for supervisor IPC")
	privacyTTLMs := flag.Int("privacy-ttl-ms", 0, "Override privacy curtain heartbeat TTL in ms (default 8000)")
	flag.Parse()

	if *showVersion {
		out := versionOutput{
			Version:  host.Version,
			Platform: runtime.GOOS,
			Arch:     runtime.GOARCH,
			Codecs:   host.SupportedCodecs(),
		}
		b, _ := json.Marshal(out)
		fmt.Println(string(b))
		return
	}

	if *probePerms {
		st, err := permissions.Probe()
		if err != nil {
			fmt.Fprintf(os.Stderr, "vela-screen-host: permission probe failed: %v\n", err)
			os.Exit(1)
		}
		b, _ := json.Marshal(st)
		fmt.Println(string(b))
		return
	}

	// Read and immediately scrub the ephemeral 256-bit IPC token from process env.
	token := os.Getenv(ipcTokenEnvVar)
	_ = os.Unsetenv(ipcTokenEnvVar)
	if token == "" {
		fmt.Fprintf(os.Stderr, "vela-screen-host: missing %s environment variable\n", ipcTokenEnvVar)
		os.Exit(2)
	}

	if (*socketPath == "" && *tcpAddr == "") || (*socketPath != "" && *tcpAddr != "") {
		fmt.Fprintln(os.Stderr, "vela-screen-host: specify exactly one of --socket <path> or --addr <host:port>")
		os.Exit(2)
	}

	network, address := "unix", *socketPath
	if *tcpAddr != "" {
		if err := validateLoopbackAddr(*tcpAddr); err != nil {
			fmt.Fprintf(os.Stderr, "vela-screen-host: %v\n", err)
			os.Exit(2)
		}
		network, address = "tcp", *tcpAddr
	}

	dialer := net.Dialer{Timeout: 5 * time.Second}
	conn, err := dialer.Dial(network, address)
	if err != nil {
		fmt.Fprintf(os.Stderr, "vela-screen-host: dial %s failed: %v\n", network, err)
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	// Ensure blocking Read() unblocks promptly on signal cancellation.
	go func() {
		<-ctx.Done()
		_ = conn.Close()
	}()

	var ctrl control.Controller
	if ctrlBin := control.ResolveBinaryPath(); ctrlBin != "" {
		ctrl = control.NewStdioClient(ctrlBin)
	}

	var privacyTTL time.Duration
	if *privacyTTLMs > 0 {
		privacyTTL = time.Duration(*privacyTTLMs) * time.Millisecond
	}

	h := host.New(conn, host.Config{
		Token:          token,
		Version:        host.Version,
		Controller:     ctrl,
		PrivacyTTL:     privacyTTL,
		IsScreenLocked: privacy.IsScreenLocked,
	})
	if err := runWithMainLoop(func() error { return h.Run(ctx) }); err != nil && !errors.Is(err, net.ErrClosed) {
		fmt.Fprintf(os.Stderr, "vela-screen-host: session error: %v\n", err)
		os.Exit(1)
	}
}
