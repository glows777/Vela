// Only the launcher, display server and local build tools need host settings.
// In particular, do not forward provider keys, sockets or profile overrides.
export function verificationEnv(scratch: string) {
  const env: Record<string, string> = {
    VELA_TEST_ROOT: scratch,
    VELA_HERDR_SOCKET: 'off',
    VELA_OPEN_ARTIFACTS: 'off',
  }
  for (const key of [
    'PATH',
    'LANG',
    'TERM',
    'SHELL',
    'TMPDIR',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
    'XAUTHORITY',
    'ELECTRON_OVERRIDE_DIST_PATH',
    'VELA_DESKTOP_VERIFY_DISCOVERY_TIMEOUT',
  ]) {
    const value = process.env[key]
    if (value) env[key] = value
  }
  return env
}
