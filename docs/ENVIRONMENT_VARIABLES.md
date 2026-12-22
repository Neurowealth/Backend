# Required Environment Variables (#1055)

The variables the backend needs in order to start, for local setup. None of
them has a default. Start from the template and replace its placeholders, which
do not all pass the format checks below:

```bash
cp .env.example .env
```

`.env.example` also describes many optional settings. The checks listed here
come from `src/config/env.ts`.

## Always required

| Variable                   | Purpose                                      | Format check                                             |
|----------------------------|----------------------------------------------|----------------------------------------------------------|
| `NODE_ENV`                 | Runtime environment                          | `development`, `staging`, `production` or `test`         |
| `DATABASE_URL`             | PostgreSQL connection string                 | starts with `postgresql://` or `postgres://`             |
| `STELLAR_NETWORK`          | Stellar network to use                       | `testnet`, `mainnet` or `futurenet`                      |
| `STELLAR_AGENT_SECRET_KEY` | Secret key of the agent wallet               | starts with `S`, 56 characters                           |
| `VAULT_CONTRACT_ID`        | Deployed vault contract                      | starts with `C`                                          |
| `USDC_TOKEN_ADDRESS`       | USDC token contract                          | starts with `C`                                          |
| `ANTHROPIC_API_KEY`        | Claude API access                            | starts with `sk-ant-`                                    |
| `JWT_SEED`                 | Signs and verifies JWTs                      | at least 32 characters (`openssl rand -base64 48`)       |
| `WALLET_ENCRYPTION_KEY`    | Encrypts stored wallet secrets               | 64 hexadecimal characters (`openssl rand -hex 32`)       |
| `TWILIO_AUTH_TOKEN`        | Validates WhatsApp webhook signatures        | at least 32 characters                                   |

The JWT variable is `JWT_SEED`. The application does not read `JWT_SECRET`.

## Also required when `NODE_ENV` is `staging` or `production`

| Variable          | Purpose                          | Format check                                               |
|-------------------|----------------------------------|------------------------------------------------------------|
| `WEBAUTHN_RP_ID`  | WebAuthn relying-party ID        | the origin's hostname, or a parent domain of it            |
| `WEBAUTHN_ORIGIN` | Origin allowed to use passkeys   | an `https://` origin with no path or trailing slash        |

In development and test these default to `localhost` and
`http://localhost:3000`.

## Using AWS SSM

With `SECRET_BACKEND=aws-ssm`, these may be left out of the environment because
they are fetched at startup: `STELLAR_AGENT_SECRET_KEY`, `ANTHROPIC_API_KEY`,
`DATABASE_URL`, `JWT_SEED`, `WALLET_ENCRYPTION_KEY` and `TWILIO_AUTH_TOKEN`.
