# API Pagination — Current Behaviour (#1054)

How list endpoints page their results today. This records existing behaviour,
including where endpoints differ; it does not define a new contract. For the
admin cursor-pagination plan, see [ADMIN_PAGINATION.md](ADMIN_PAGINATION.md).

## Shared `page` / `limit` contract

Defined by `paginationSchema` in `src/utils/pagination.ts`.

| Parameter | Default | Allowed values      |
|-----------|---------|---------------------|
| `page`    | `1`     | integer, 1 or more  |
| `limit`   | `20`    | integer, 1 to 50    |

Out-of-range or non-numeric values fail validation; they are not clamped.
`buildPaginationMeta` adds these fields to the response: `page`, `limit`,
`total`, `totalPages`, `hasNext`, `hasPrevious`.

Endpoints using it:

- `GET /api/v1/transactions/:userId`
- `GET /api/v1/portfolio/:userId`
- `GET /api/v1/deposit/recurring/by-user/:userId`
- `GET /api/v1/alerts/:userId`
- `GET /api/v1/webhooks`
- `GET /api/v1/keys`
- `GET /api/v1/sessions`
- `GET /api/v1/approvals`

## Endpoints that define their own rules

| Endpoint                                  | Parameters        | Default `limit` | Max `limit` | Invalid input          |
|-------------------------------------------|-------------------|-----------------|-------------|------------------------|
| `GET /api/v1/agent/decisions`             | `page`, `limit`   | 20              | 50          | rejected               |
| `GET /api/v1/strategies/marketplace`      | `page`, `limit`   | 20              | 50          | rejected               |
| `GET /api/v1/portfolio/:userId/suggestions` | `page`, `limit` | 20              | 50          | rejected               |
| `GET /api/v1/deposit/recurring/:id/runs`  | `page`, `limit`   | 20              | 100         | rejected               |
| `GET /api/v1/referrals/leaderboard`       | `page`, `limit`   | 20              | 100         | clamped or defaulted   |
| `GET /api/v1/alerts/:id/fires`            | `page`, `limit`   | 20              | none        | not validated          |
| `GET /api/v1/admin/audit/export`          | `page`, `limit`   | 50              | 200         | rejected               |
| `GET /api/v1/admin/agent/decisions`       | `page`, `limit`   | 10              | 50          | clamped or defaulted   |
| `GET /api/v1/admin/dlq/inspect`           | `limit`, `offset` | 50              | 500         | rejected               |
| `GET /api/v1/admin/outbox`                | `limit`, `offset` | 50              | 500         | clamped or defaulted   |
| `GET /api/v1/admin/messages`              | `limit`, `offset` | 50              | 500         | clamped or defaulted   |
| `GET /api/v1/admin/erasure/requests`      | `limit`, `offset` | 50              | 500         | clamped or defaulted   |

This table covers the endpoints listed here; check the route before relying on
an endpoint that is not listed.

## Cursor helpers

`src/utils/pagination.ts` also provides `cursorPaginationSchema`
(`limit` 1 to 100, default 25), `buildCursorQuery` and `sliceCursorPage`.
No route calls them yet.
