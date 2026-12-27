// Only local, explicitly configured providers. Reject any other HTTP destination.
export function clientEnv(home: string) {
  return {
    HOME: home,
    TMPDIR: home,
    PATH: process.env.PATH,
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1',
    no_proxy: '127.0.0.1',
  }
}
