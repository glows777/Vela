import { expect, test } from 'bun:test'
import { sanitizeErrorDetail } from '../../../src/driver/external/error-detail.ts'
import {
  WireError,
  WireErrorClassifier,
  wireErrorHint,
  wireErrorKind,
} from '../../../src/driver/external/wire-errors.ts'

test('sanitizeErrorDetail redacts credential keys, quoted token forms, and doubly JSON-escaped secrets', () => {
  const cases: Array<{
    name: string
    input: string
    expected: string
    secrets?: string[]
  }> = [
    {
      name: 'credential=',
      input: 'credential=CCC666',
      expected: 'credential=[redacted]',
    },
    {
      name: 'prefixed credential=',
      input: 'client_credential=CCC666',
      expected: 'client_credential=[redacted]',
    },
    {
      name: 'aws_secret_access_key=',
      input: 'aws_secret_access_key=WWW777',
      expected: 'aws_secret_access_key=[redacted]',
    },
    {
      name: 'uppercase AWS_SECRET_ACCESS_KEY=',
      input: 'AWS_SECRET_ACCESS_KEY=WWW777',
      expected: 'AWS_SECRET_ACCESS_KEY=[redacted]',
    },
    {
      name: 'secret_access_key=',
      input: 'secret_access_key=WWW777',
      expected: 'secret_access_key=[redacted]',
    },
    {
      name: 'secret_key=',
      input: 'secret_key=abc123secret',
      expected: 'secret_key=[redacted]',
    },
    {
      name: 'hyphenated secret-key:',
      input: 'secret-key: abc123secret',
      expected: 'secret-key: [redacted]',
    },
    {
      name: 'compact secretkey=',
      input: 'secretkey=abc123secret',
      expected: 'secretkey=[redacted]',
    },
    {
      name: 'access_key=',
      input: 'access_key=AAA111',
      expected: 'access_key=[redacted]',
    },
    {
      name: 'aws_access_key=',
      input: 'aws_access_key=AAA111',
      expected: 'aws_access_key=[redacted]',
    },
    {
      name: 'single-quoted space-separated token',
      input: "token 'QQQ888'",
      expected: "token '[redacted]'",
    },
    {
      name: 'double-quoted space-separated token',
      input: 'token "QQQ888"',
      expected: 'token "[redacted]"',
    },
    {
      name: 'quoted secret with spaces',
      input: "secret 'my secret value'",
      expected: "secret '[redacted]'",
    },
    {
      name: 'CLI flag quoted token',
      input: "--token 'QQQ888'",
      expected: "--token '[redacted]'",
    },
    {
      name: 'quoted credential',
      input: 'credential "CCC666"',
      expected: 'credential "[redacted]"',
    },
    {
      name: 'empty quoted token stays unchanged',
      input: "token ''",
      expected: "token ''",
    },
    {
      name: 'already-redacted quoted token stays unchanged',
      input: "token '[redacted]'",
      expected: "token '[redacted]'",
    },
    {
      name: 'single-quoted token with escaped quote',
      input: "token 'abc\\'def'",
      expected: "token '[redacted]'",
    },
    {
      name: 'double-quoted token with escaped quote',
      input: 'token "abc\\"def"',
      expected: 'token "[redacted]"',
    },
    {
      name: 'single-quoted token ending with escaped backslash preserves next token',
      input: "token 'abc\\\\' 'public'",
      expected: "token '[redacted]' 'public'",
    },
    {
      name: 'double-quoted token ending with escaped backslash preserves next token',
      input: 'token "abc\\\\" "public"',
      expected: 'token "[redacted]" "public"',
    },
    {
      name: 'unclosed single-quoted token is redacted to end',
      input: "token 'SECRET123",
      expected: "token '[redacted]",
    },
    {
      name: 'unclosed double-quoted token is redacted to end',
      input: 'token "SECRET123',
      expected: 'token "[redacted]',
    },
    {
      name: 'unclosed quoted token ending with lone backslash is redacted',
      input: "token 'SECRET123\\",
      expected: "token '[redacted]",
    },
    {
      name: 'quoted token truncated across MAX_SCAN_LENGTH is redacted',
      input: `${' '.repeat(8180)}token 'QQQ888999'`,
      expected: "token '[redacted]",
    },
    {
      name: 'overlapping known secrets strip longest match first',
      input: 'err: abcdef and abc',
      expected: 'err: [redacted] and [redacted]',
      secrets: ['abc', 'abcdef'],
    },
    {
      name: 'overlapping escaped known secrets strip longest match first',
      input: `err: ${JSON.stringify({ s: 'abc"def' })}`,
      expected: 'err: {"s":"[redacted]"}',
      secrets: ['abc', 'abc"def'],
    },
    {
      name: 'combined upstream rejection line',
      input:
        "lock busy; credential=CCC666 aws_secret_access_key=WWW777 token 'QQQ888'",
      expected:
        "lock busy; credential=[redacted] aws_secret_access_key=[redacted] token '[redacted]'",
    },
    {
      name: 'raw known secret with quotes and newline',
      input: 'err: tok"a\\b\nc',
      expected: 'err: [redacted]',
      secrets: ['tok"a\\b\nc'],
    },
    {
      name: 'singly JSON-escaped known secret',
      input: `err: ${JSON.stringify({ s: 'tok"a\\b\nc' })}`,
      expected: 'err: {"s":"[redacted]"}',
      secrets: ['tok"a\\b\nc'],
    },
    {
      name: 'doubly JSON-escaped known secret',
      input: `err: ${JSON.stringify(JSON.stringify({ s: 'tok"a\\b\nc' }))}`,
      expected: 'err: "{\\"s\\":\\"[redacted]\\"}"',
      secrets: ['tok"a\\b\nc'],
    },
    {
      name: 'plain known secret inside doubly JSON-escaped body',
      input: `err: ${JSON.stringify(JSON.stringify({ s: 'ctrl-tok-999' }))}`,
      expected: 'err: "{\\"s\\":\\"[redacted]\\"}"',
      secrets: ['ctrl-tok-999'],
    },
  ]

  for (const { name, input, expected, secrets } of cases) {
    expect(sanitizeErrorDetail(input, secrets), name).toBe(expected)
  }
})

test('sanitizeErrorDetail preserves allowlisted status words after token:/secret: and avoids stray ]', () => {
  const cases: Array<{
    name: string
    input: string
    expected: string
    secrets?: string[]
  }> = [
    {
      name: 'token: expired reason preserved',
      input: 'token: expired, run /login',
      expected: 'token: expired, run /login',
    },
    {
      name: 'client secret: invalid_client preserved',
      input: 'client secret: invalid_client',
      expected: 'client secret: invalid_client',
    },
    {
      name: 'client_secret: invalid_client preserved',
      input: 'client_secret: invalid_client',
      expected: 'client_secret: invalid_client',
    },
    {
      name: 'access_token: expired preserved',
      input: 'access_token: expired',
      expected: 'access_token: expired',
    },
    {
      name: 'refresh_token: revoked preserved',
      input: 'refresh_token: revoked',
      expected: 'refresh_token: revoked',
    },
    {
      name: 'uppercase status word preserved',
      input: 'token: EXPIRED',
      expected: 'token: EXPIRED',
    },
    {
      name: 'token: with non-allowlisted prefix-matching value is redacted',
      input: 'token: expired123',
      expected: 'token: [redacted]',
    },
    {
      name: 'token=expired is still redacted',
      input: 'token=expired',
      expected: 'token=[redacted]',
    },
    {
      name: 'JSON-quoted token expired is still redacted',
      input: '{"token":"expired"}',
      expected: '{"token":"[redacted]"}',
    },
    {
      name: 'password: expired is still redacted',
      input: 'password: expired',
      expected: 'password: [redacted]',
    },
    {
      name: 'credential: expired is still redacted',
      input: 'credential: expired',
      expected: 'credential: [redacted]',
    },
    {
      name: 'secret_key: expired is still redacted',
      input: 'secret_key: expired',
      expected: 'secret_key: [redacted]',
    },
    {
      name: 'x-auth-token: expired header is still redacted',
      input: 'x-auth-token: expired',
      expected: 'x-auth-token: [redacted]',
    },
    {
      name: 'Authorization Bearer without stray ]',
      input: 'Authorization: Bearer topsecret',
      expected: 'Authorization: Bearer [redacted]',
    },
    {
      name: 'already-redacted Authorization Bearer stays unchanged',
      input: 'Authorization: Bearer [redacted]',
      expected: 'Authorization: Bearer [redacted]',
    },
    {
      name: 'Authorization Basic without stray ]',
      input: 'Authorization: Basic dXNlcjpwYXNz',
      expected: 'Authorization: Basic [redacted]',
    },
    {
      name: 'Authorization token without stray ]',
      input: 'Authorization: token ghp_abcdef123456',
      expected: 'Authorization: token [redacted]',
    },
    {
      name: 'Authorization token with single-quoted value',
      input: "Authorization: token 'QQQ888'",
      expected: "Authorization: token '[redacted]'",
    },
    {
      name: 'Authorization token with double-quoted value',
      input: 'Authorization: token "QQQ888"',
      expected: 'Authorization: token "[redacted]"',
    },
    {
      name: 'Authorization Bearer with single-quoted value',
      input: "Authorization: Bearer 'topsecret'",
      expected: "Authorization: Bearer '[redacted]'",
    },
    {
      name: 'Authorization Basic with double-quoted value',
      input: 'Authorization: Basic "dXNlcjpwYXNz"',
      expected: 'Authorization: Basic "[redacted]"',
    },
    {
      name: 'Authorization token with escaped single quote',
      input: "Authorization: token 'abc\\'def'",
      expected: "Authorization: token '[redacted]'",
    },
    {
      name: 'Authorization token ending with escaped backslash preserves trailing value',
      input: "Authorization: token 'abc\\\\' 'public'",
      expected: "Authorization: token '[redacted]' 'public'",
    },
    {
      name: 'Authorization token with unclosed quote',
      input: "Authorization: token 'SECRET123",
      expected: "Authorization: token '[redacted]",
    },
    {
      name: 'Authorization Bearer with already-redacted suffix redacts completely',
      input: 'Authorization: Bearer [redacted]123',
      expected: 'Authorization: Bearer [redacted]',
    },
    {
      name: 'Authorization token with already-redacted quoted value stays unchanged',
      input: "Authorization: token '[redacted]'",
      expected: "Authorization: token '[redacted]'",
    },
    {
      name: 'Authorization Bearer with already-redacted quoted value stays unchanged',
      input: "Authorization: Bearer '[redacted]'",
      expected: "Authorization: Bearer '[redacted]'",
    },
    {
      name: 'JSON Authorization Bearer without stray ]',
      input: '{"Authorization":"Bearer topsecret"}',
      expected: '{"Authorization":"Bearer [redacted]"}',
    },
    {
      name: 'JSON Authorization Bearer with known secret without stray ]',
      input: '{"Authorization":"Bearer ctrl-tok"}',
      expected: '{"Authorization":"Bearer [redacted]"}',
      secrets: ['ctrl-tok'],
    },
    {
      name: 'x-api-key without stray ]',
      input: 'x-api-key: xk123',
      expected: 'x-api-key: [redacted]',
    },
    {
      name: 'x-api-key with known secret without stray ]',
      input: 'x-api-key: xk123',
      expected: 'x-api-key: [redacted]',
      secrets: ['xk123'],
    },
    {
      name: 'x-auth-token without stray ]',
      input: 'x-auth-token: xt123',
      expected: 'x-auth-token: [redacted]',
    },
    {
      name: 'x-goog-api-key without stray ]',
      input: 'x-goog-api-key: xg123',
      expected: 'x-goog-api-key: [redacted]',
    },
    {
      name: 'JSON x-api-key without stray ]',
      input: '{"x-api-key":"xk123"}',
      expected: '{"x-api-key":"[redacted]"}',
    },
    {
      name: 'Cookie with known secret without stray ]',
      input: 'Cookie: mycookie',
      expected: 'Cookie: [redacted]',
      secrets: ['mycookie'],
    },
    {
      name: 'query key= with known secret without stray ]',
      input: '?key=k999',
      expected: '?key=[redacted]',
      secrets: ['k999'],
    },
    {
      name: 'token= with known secret without stray ]',
      input: 'token=t888',
      expected: 'token=[redacted]',
      secrets: ['t888'],
    },
    {
      name: 'outer bracket preserved around Bearer token',
      input: '[error: Bearer topsecret]',
      expected: '[error: Bearer [redacted]]',
    },
    {
      name: 'partial known-secret overlap inside Bearer still redacted completely',
      input: 'Authorization: Bearer abc123',
      expected: 'Authorization: Bearer [redacted]',
      secrets: ['abc'],
    },
    {
      name: 'partial known-secret overlap inside token= still redacted completely',
      input: 'token=abc123',
      expected: 'token=[redacted]',
      secrets: ['abc'],
    },
    {
      name: 'Claude set_model error without stray ]',
      input:
        'Claude rejected set_model: Unknown model foo; Authorization: Bearer topsecret',
      expected:
        'Claude rejected set_model: Unknown model foo; Authorization: Bearer [redacted]',
    },
    {
      name: 'double-quoted multi-word credentials after colon (#974)',
      input:
        'Codex rejected turn/start (-32000): login failed; secret: "my pass phrase"; password: "correct horse"; api_key: "abc def"',
      expected:
        'Codex rejected turn/start (-32000): login failed; secret: "[redacted]"; password: "[redacted]"; api_key: "[redacted]"',
    },
    {
      name: 'x-api-key and header variants with quoted multi-word values (#974)',
      input:
        'x-api-key: "abc def"; x-auth-token=\'one two\'; x-goog-api-key="three four"',
      expected:
        'x-api-key: "[redacted]"; x-auth-token=\'[redacted]\'; x-goog-api-key="[redacted]"',
    },
    {
      name: 'single-quoted and equals-separated multi-word values (#974)',
      input:
        'secret="my pass phrase" password=\'one two three\' "api_key": "a b c" token: "foo" trailing',
      expected:
        'secret="[redacted]" password=\'[redacted]\' "api_key": "[redacted]" token: "[redacted]" trailing',
    },
    {
      name: 'escaped and unclosed quoted multi-word values after colon (#974)',
      input:
        'secret: "my \\"inner\\" phrase"; password: "unterminated two words',
      expected: 'secret: "[redacted]"; password: "[redacted]',
    },
    {
      name: 'allowlisted status word stays readable unquoted while quoted is redacted (#974)',
      input: 'token: expired; token: "expired"; secret: ""',
      expected: 'token: expired; token: "[redacted]"; secret: ""',
    },
  ]

  for (const { name, input, expected, secrets } of cases) {
    expect(sanitizeErrorDetail(input, secrets), name).toBe(expected)
  }
})

test('sanitizeErrorDetail keeps existing shapes, plain prose, bounds, and linear scan behavior', () => {
  expect(sanitizeErrorDetail(null)).toBeUndefined()
  expect(sanitizeErrorDetail('   \n\t  ')).toBeUndefined()
  expect(sanitizeErrorDetail('The token expired, please log in again')).toBe(
    'The token expired, please log in again',
  )
  expect(sanitizeErrorDetail('Invalid bearer token expired')).toBe(
    'Invalid bearer token expired',
  )
  expect(
    sanitizeErrorDetail(
      'api_key=ak123 OPENAI_API_KEY=oak123 "token": "t123" https://user:pass@proxy.local?key=k999&access_token=at123 Cookie: sid=abc; pref=1',
    ),
  ).toBe(
    'api_key=[redacted] OPENAI_API_KEY=[redacted] "token": "[redacted]" https://[redacted]@proxy.local?key=[redacted]&access_token=[redacted] Cookie: [redacted]',
  )
  for (const token of [
    'sk-ant-12345678',
    'ghp_abcdef123456',
    'github_pat_0123456789',
    'xoxb-12345678',
    'AKIAIOSFODNN7EXAMPLE',
    'AIzaSyA1234567890123',
    'eyJaaaaaaaaaa.eyJbbbbbbbbbb.eyJcccccccccc',
  ]) {
    expect(sanitizeErrorDetail(`leaked ${token}`)).toBe('leaked [redacted]')
  }
  const long = sanitizeErrorDetail('x'.repeat(20_000))
  expect(long?.length).toBeLessThanOrEqual(200)
  expect(long?.endsWith('…')).toBe(true)

  const start = performance.now()
  sanitizeErrorDetail('a-'.repeat(4096))
  sanitizeErrorDetail(`token=${'[redacted'.repeat(800)}`)
  sanitizeErrorDetail(`token '${'\\'.repeat(8001)}`)
  sanitizeErrorDetail(`token '${"\\'".repeat(4000)}`)
  sanitizeErrorDetail(`token "${'a'.repeat(8000)}`)
  sanitizeErrorDetail(`secret: '${"\\'".repeat(4000)}`)
  sanitizeErrorDetail(`x-api-key: "${'a'.repeat(8000)}`)
  sanitizeErrorDetail(`Authorization: token '${"\\'".repeat(4000)}`)
  expect(performance.now() - start).toBeLessThan(200)
})

test('WireErrorClassifier maps all 6 ClassifiedWireError variants 1:1 onto AgentErrorKind + errorHint', () => {
  const auth = WireErrorClassifier.toError({
    engine: 'claude-code',
    kind: 'refusal',
    method: 'set_model',
    raw: '401 Unauthorized: Bearer sk-secret1234',
  })
  expect(auth).toBeInstanceOf(WireError)
  expect(auth.classified.kind).toBe('AuthError')
  expect(auth.errorKind).toBe('auth')
  expect(auth.errorHint).toBe(wireErrorHint('auth'))
  expect(auth.message).not.toContain('sk-secret1234')

  const billing = WireErrorClassifier.toTurnFailure('codex', {
    message: 'Quota exceeded for sk-proj-secret1234',
  })
  expect(billing.errorKind).toBe('billing')
  expect(billing.errorHint).toBe(wireErrorHint('billing'))
  expect(billing.error).not.toContain('sk-proj-secret1234')

  const rateLimit = WireErrorClassifier.toTurnFailure(
    'claude-code',
    'Rate limit hit; api_key=sk-12345678',
  )
  expect(rateLimit.errorKind).toBe('rate_limit')
  expect(rateLimit.errorHint).toBe(wireErrorHint('rate_limit'))
  expect(rateLimit.error).not.toContain('sk-12345678')

  const refusal = WireErrorClassifier.toError({
    engine: 'pi',
    kind: 'refusal',
    method: 'set_model',
    raw: 'Rejected bad-model',
  })
  expect(refusal.classified.kind).toBe('ExplicitRefusal')
  expect(refusal.errorKind).toBe('provider')
  expect(refusal.errorHint).toBe(wireErrorHint('provider'))
  expect(refusal.message).toBe('Pi rejected set_model: Rejected bad-model')

  const drop = WireErrorClassifier.toError({
    engine: 'codex',
    kind: 'transport',
    dropReason: 'stream_closed',
    fallbackMessage: 'Codex closed its App Server stream',
  })
  expect(drop.classified.kind).toBe('TransportDrop')
  expect(drop.errorKind).toBe('network')
  expect(drop.errorHint).toBe(wireErrorHint('network'))

  const exit = WireErrorClassifier.classify({
    engine: 'pi',
    raw: 'External driver exited (SIGKILL)',
  })
  expect(exit.kind).toBe('ProcessExit')
  expect(wireErrorKind(exit)).toBe('provider')

  const unknown = WireErrorClassifier.toError({
    engine: 'codex',
    raw: `unexpected ${'x'.repeat(300)} token=secret123`,
  })
  expect(unknown.classified.kind).toBe('UnknownPeerError')
  expect(unknown.errorKind).toBe('unknown')
  expect(unknown.errorHint).toBe(wireErrorHint('unknown'))
  expect(unknown.message.length).toBeLessThanOrEqual(200)
  expect(unknown.message).not.toContain('secret123')
})

test('WireErrorClassifier.toRunFailure never leaks raw credentials on non-WireError failures', () => {
  const authFail = WireErrorClassifier.toRunFailure(
    'codex',
    new Error(
      'Transport error: 401 Unauthorized Authorization: Bearer sk-proj-secret999 token=my-secret-token',
    ),
  )
  expect(authFail.errorKind).toBe('auth')
  expect(authFail.error).not.toContain('sk-proj-secret999')
  expect(authFail.error).not.toContain('my-secret-token')

  const unknownFail = WireErrorClassifier.toRunFailure(
    'pi',
    new Error(
      'Unexpected failure with https://user:pass@proxy.local and x-api-key: xk-secret-123 and sk-ant-12345678',
    ),
  )
  expect(unknownFail.errorKind).toBe('unknown')
  expect(unknownFail.error).not.toContain('user:pass')
  expect(unknownFail.error).not.toContain('xk-secret-123')
  expect(unknownFail.error).not.toContain('sk-ant-12345678')
})

test('sanitizeErrorDetail redacts non-bearer Authorization schemes and password-only URL userinfo', () => {
  const apiKeyHeader = sanitizeErrorDetail(
    'Authorization: ApiKey my-super-secret-key-123',
  )
  expect(apiKeyHeader).not.toContain('my-super-secret-key-123')

  const passwordOnlyUrl = sanitizeErrorDetail(
    'https://:secretpass@proxy.local/v1',
  )
  expect(passwordOnlyUrl).not.toContain('secretpass')
})
