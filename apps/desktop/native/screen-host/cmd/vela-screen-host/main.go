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
	"syscall"
	"time"

	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/host"
	"github.com/glows777/vela/apps/desktop/native/screen-host/internal/permissions"
)

const ipcTokenEnvVar = "VELA_SCREEN_IPC_TOKEN"

type versionOutput struct {
	Version  string   `json:"version"`
	Platform string   `json:"platform"`
	Arch     string   `json:"arch"`
	Codecs   []string `json:"codecs"`
}

func main() {
	showVersion := flag.Bool("version", false, "Print version metadata JSON and exit")
	probePerms := flag.Bool("probe-permissions", false, "Probe macOS TCC permissions non-blockingly and exit")
	socketPath := flag.String("socket", "", "Unix domain socket path for supervisor IPC")
	tcpAddr := flag.String("addr", "", "Loopback TCP address (host:port) for supervisor IPC")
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

	h := host.New(conn, host.Config{
		Token:   token,
		Version: host.Version,
	})
	if err := h.Run(ctx); err != nil && !errors.Is(err, net.ErrClosed) {
		fmt.Fprintf(os.Stderr, "vela-screen-host: session error: %v\n", err)
		os.Exit(1)
	}
}
