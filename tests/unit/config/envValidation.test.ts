/**
 * Startup-validation tests for src/config/env.ts (#789).
 *
 * These load a fresh copy of the config module with a bad override and assert
 * that module import throws, naming the offending variable. Before #789 a typo
 * like `REFERRAL_MIN_ACTIVATION_DEPOSIT=ten` produced `NaN`, which compares
 * false against every bound and silently disabled the money guard.
 *
 * `jest.isolateModules` is required because env.ts builds `config` once at
 * module scope; resetting the registry is the only way to observe a second
 * startup pass in one Jest process.
 */

import { ConfigError } from '../../../src/config/env'

type EnvModule = typeof import('../../../src/config/env')

function loadConfigWith(
  overrides: Record<string, string>
): EnvModule['config'] {
  const previous: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key]
    process.env[key] = value
  }

  try {
    let loaded: EnvModule | undefined
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      loaded = require('../../../src/config/env') as EnvModule
    })
    if (!loaded) throw new Error('config module failed to load')
    return loaded.config
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('config startup validation (#789)', () => {
  it('loads with the .env.test defaults', () => {
    const config = loadConfigWith({})
    expect(config.port).toBeGreaterThan(0)
    expect(config.referral.minActivationDeposit).toBeGreaterThanOrEqual(0)
  })

  it('applies valid overrides', () => {
    const config = loadConfigWith({
      PORT: '4321',
      RATE_LIMIT_MAX: '250',
      REFERRAL_MIN_ACTIVATION_DEPOSIT: '25.5',
      SENTRY_TRACES_SAMPLE_RATE: '0.5',
    })
    expect(config.port).toBe(4321)
    expect(config.security.rateLimit.max).toBe(250)
    expect(config.referral.minActivationDeposit).toBe(25.5)
    expect(config.telemetry.sentryTracesSampleRate).toBe(0.5)
  })

  it('rejects a non-numeric money setting instead of producing NaN', () => {
    expect(() =>
      loadConfigWith({ REFERRAL_MIN_ACTIVATION_DEPOSIT: 'abc' })
    ).toThrow(/REFERRAL_MIN_ACTIVATION_DEPOSIT/)
  })

  it('rejects a negative rate-limit maximum', () => {
    expect(() => loadConfigWith({ RATE_LIMIT_MAX: '-1' })).toThrow(
      /RATE_LIMIT_MAX/
    )
  })

  it('rejects a fractional value for an integer setting', () => {
    expect(() => loadConfigWith({ PORT: '3001.5' })).toThrow(/PORT/)
  })

  it('rejects a non-numeric port', () => {
    expect(() => loadConfigWith({ PORT: 'http' })).toThrow(/PORT/)
  })

  it('rejects a zero JWT TTL', () => {
    expect(() => loadConfigWith({ JWT_ACCESS_TTL_MIN: '0' })).toThrow(
      /JWT_ACCESS_TTL_MIN/
    )
  })

  it('rejects a Sentry sample rate above 1', () => {
    expect(() => loadConfigWith({ SENTRY_TRACES_SAMPLE_RATE: '2' })).toThrow(
      /SENTRY_TRACES_SAMPLE_RATE/
    )
  })

  it('rejects a negative Sentry sample rate', () => {
    expect(() => loadConfigWith({ SENTRY_TRACES_SAMPLE_RATE: '-0.1' })).toThrow(
      /SENTRY_TRACES_SAMPLE_RATE/
    )
  })

  it('rejects a negative fiat rate-drift tolerance', () => {
    expect(() =>
      loadConfigWith({ FIAT_RATE_DRIFT_TOLERANCE_PCT: '-1' })
    ).toThrow(/FIAT_RATE_DRIFT_TOLERANCE_PCT/)
  })

  it('rejects a zero fiat quote-lock TTL', () => {
    expect(() => loadConfigWith({ FIAT_QUOTE_LOCK_TTL_MS: '0' })).toThrow(
      /FIAT_QUOTE_LOCK_TTL_MS/
    )
  })
})

describe('env config error codes and logging (#789)', () => {
  it('throws ConfigError with machine-readable code on validation failure', () => {
    expect(() => {
      loadConfigWith({ STELLAR_NETWORK: 'invalid-network' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_INVALID_STELLAR_NETWORK'
      )
    })
  })

  it('includes machine-readable code for missing STELLAR_AGENT_SECRET_KEY', () => {
    expect(() => {
      loadConfigWith({
        STELLAR_AGENT_SECRET_KEY: '',
        SECRET_BACKEND: undefined,
      })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_MISSING_STELLAR_AGENT_SECRET_KEY]')
      )
    })
  })

  it('includes machine-readable code for invalid WALLET_ENCRYPTION_KEY format', () => {
    expect(() => {
      loadConfigWith({ WALLET_ENCRYPTION_KEY: 'not-hex' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_WALLET_ENCRYPTION_KEY]')
      )
    })
  })

  it('includes machine-readable code for weak JWT_SEED', () => {
    expect(() => {
      loadConfigWith({ JWT_SEED: 'short' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_WEAK_JWT_SEED]')
      )
    })
  })

  it('includes machine-readable code for invalid ANTHROPIC_API_KEY prefix', () => {
    expect(() => {
      loadConfigWith({ ANTHROPIC_API_KEY: 'invalid-prefix' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_ANTHROPIC_API_KEY]')
      )
    })
  })

  it('includes machine-readable code for weak TWILIO_AUTH_TOKEN', () => {
    expect(() => {
      loadConfigWith({ TWILIO_AUTH_TOKEN: 'short' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_WEAK_TWILIO_AUTH_TOKEN]')
      )
    })
  })

  it('includes machine-readable code for invalid DATABASE_URL', () => {
    expect(() => {
      loadConfigWith({ DATABASE_URL: 'mysql://localhost' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_DATABASE_URL]')
      )
    })
  })

  it('includes machine-readable code for invalid VAULT_CONTRACT_ID', () => {
    expect(() => {
      loadConfigWith({ VAULT_CONTRACT_ID: 'invalid-contract-id' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_VAULT_CONTRACT_ID]')
      )
    })
  })

  it('includes machine-readable code for invalid USDC_TOKEN_ADDRESS', () => {
    expect(() => {
      loadConfigWith({ USDC_TOKEN_ADDRESS: 'invalid-token-address' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_USDC_TOKEN_ADDRESS]')
      )
    })
  })

  it('includes machine-readable code for invalid NODE_ENV', () => {
    expect(() => {
      loadConfigWith({ NODE_ENV: 'invalid-env' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_NODE_ENV]')
      )
    })
  })

  it('includes machine-readable code for invalid STELLAR_RPC_URL', () => {
    expect(() => {
      loadConfigWith({ STELLAR_RPC_URL: 'http://insecure-url' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_VALIDATION_FAILED' &&
        error.message.includes('[ENV_INVALID_STELLAR_RPC_URL]')
      )
    })
  })

  it('throws ConfigError with code for invalid STELLAR_AGENT_SECRET_KEY format', () => {
    expect(() => {
      loadConfigWith({ STELLAR_AGENT_SECRET_KEY: 'invalid-not-s-prefix' })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_INVALID_STELLAR_KEY_FORMAT'
      )
    })
  })

  it('throws ConfigError with code for invalid STELLAR_AGENT_SECRET_KEY length', () => {
    expect(() => {
      loadConfigWith({ STELLAR_AGENT_SECRET_KEY: 'S' + 'A'.repeat(50) })
    }).toThrow((error: any) => {
      return (
        error instanceof ConfigError &&
        error.code === 'ENV_INVALID_STELLAR_KEY_LENGTH'
      )
    })
  })
})
