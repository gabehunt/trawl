---
title: Reverse API Engineer & HAR
description: Capture Tier 3 traffic from TRAWL as HAR files and engineer API clients with reverse-api-engineer.
---

# Reverse API Engineer & HAR

TRAWL's `har: true` option records the browser tier's network traffic into a standard HAR
1.2 file. On a site protected by a WAF or challenge, run the capture through **Tier 3**
(TRAWL's fresh browser solve), then hand the HAR to
[reverse-api-engineer](https://github.com/kalil0321/reverse-api-engineer) (RAE) to generate
a typed API client. The two tools stay independently deployable: they meet only at a HAR
file (or the `/hars/:runId` download).

## How the handoff works

TRAWL writes saved captures in the layout RAE uses for its own runs:

```text
<HAR_DIR>/<runId>/recording.har    # standard HAR 1.2, bodies embedded
<HAR_DIR>/<runId>/metadata.json    # run id, target URL, entry/byte counts, timestamps
```

RAE's engineer mode reads `<runs>/har/<runId>/recording.har` and does not require the run to
be in its history first. So pointing TRAWL's `HAR_DIR` at RAE's `~/.reverse-api/runs/har`
directory (on the same host) or bind-mounting that directory at `/data/hars` (Docker) makes
this work:

```sh
# 1. Capture a page through Tier 3, recorded to RAE's runs/har/<runId>/
curl -X POST http://localhost:8191/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/search?q=widgets","skipHttp":true,"maxTier":3,"har":true,"harRunId":"abc123def456"}'
# -> { "tier": 3, ..., "har": { "log": ... }, "harFile": { "runId": "abc123def456", "path": ".../recording.har", "url": "/hars/abc123def456", ... } }

# 2. Let RAE engineer the capture (runId from the response)
reverse-api-engineer engineer abc123def456 -p "fetch search results"
```

Without a shared directory, download the HAR and place it under RAE's run layout yourself
(or pass `--output-dir` to RAE for a custom runs directory):

```sh
curl -s http://localhost:8191/hars/abc123def456 -o recording.har
```

`GET /hars` lists saved captures; `DELETE /hars/abc123def456` removes one.

## Docker setup

Compose sets `HAR_DIR=/data/hars` and mounts a `trawl_hars` volume there by default. To let
RAE on the host read captures directly, use the included override, which bind-mounts a host
directory at `/data/hars` instead:

```sh
RAE_HAR_DIR="$HOME/.reverse-api/runs/har" \
  docker compose -f docker-compose.yml -f docker-compose.har.yml up -d
```

The override also works with `docker-compose.minimal.yml` or `docker-compose.prod.yml` in
place of `docker-compose.yml`.

If RAE runs inside another container or on another machine, mount a shared volume in both or
fetch captures over HTTP from `GET /hars/:runId`; nothing in TRAWL depends on RAE being
installed.

## Capturing an interactive flow (Tier 3 session HAR)

A one-shot `/scrape` captures the requests made while the page loads. To record clicks,
search submission, pagination or login steps on a protected site, create a `keepPage`
session with `har: true` and drive it; every operation appends to the same HAR.

```sh
# Create a session that keeps its page and records one HAR
curl -X POST http://localhost:8191/sessions \
  -H 'Content-Type: application/json' \
  -d '{"id":"flow","keepPage":true,"har":true,"harRunId":"flow00000001"}'

# Navigate through Tier 3
curl -X POST http://localhost:8191/sessions/flow/scrape \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/products","skipHttp":true,"maxTier":3}'

# Interact; each call records the traffic it causes
curl -X POST http://localhost:8191/sessions/flow/click \
  -H 'Content-Type: application/json' -d '{"text":"Next page"}'
curl -X POST http://localhost:8191/sessions/flow/type \
  -H 'Content-Type: application/json' -d '{"selector":"input[name=q]","text":"widgets"}'

# Read the cumulative HAR (also saved to HAR_DIR after each operation)
curl http://localhost:8191/sessions/flow/har
curl -X DELETE http://localhost:8191/sessions/flow
```

Session HAR recording covers the retained main page. `har: true` requires `keepPage: true`,
and `harRunId` requires `har: true` and must be 1-64 letters, numbers, underscores or
hyphens (or omit it to generate a 12-hex id). Navigations and API calls made by the page
while you click/type/eval all land in the same capture.

## What is in the HAR

Each exchange becomes a HAR 1.2 `entries[]` item with:

- `request`: method, URL, query string, headers, cookies, post data (base64 when binary)
- `response`: status, headers, Set-Cookie cookies, redirect target, content (text or base64)
- timings (`send`/`wait`/`receive`), `_resourceType` (e.g. `xhr`, `fetch`, `document`),
  `serverIPAddress` and `_transferSize` when the browser reports it

Response bodies are embedded for text-like content and `document`/`xhr`/`fetch` exchanges;
image/font/media bodies are skipped to keep captures small. Everything is bounded:
`HAR_MAX_ENTRIES` (default 1000), `HAR_MAX_BODY_BYTES` (2 MiB), `HAR_MAX_TOTAL_BYTES`
(16 MiB) and `HAR_BODY_TIMEOUT_MS` (3000). Omitted bodies keep the exchange and carry a
note in `response.content.comment`; dropped requests are counted in `log.comment`. The
inline `har` field and the saved `recording.har` are the same document.

Captures contain live cookies, authorization headers, CSRF tokens and response data. They
are written 0600 inside a 0700 directory, but TRAWL's API is unauthenticated by design -
keep it on a trusted network, never commit HAR files, and delete them when done.

## Notes for this fork

- TRAWL changes live in this repository (`gabehunt/trawl`, the `rea-trawl` workspace); RAE
  and the later scraping CLI depend on it only through the HTTP API and the on-disk HAR
  layout above.
- If `har: true` comes back with `har` unset and `harError` saying a browser tier is
  required, force Tier 3 with `skipHttp: true` and `maxTier: 3` (or `SCRAPE_MIN_TIER=3`).
  `maxTier: 3` keeps the request off Tier 4 residential proxies.
- Combining `har: true` with `harRunId` without `HAR_DIR` configured still returns the
  inline `har` and sets `harError` explaining that no file was written.
