# Caddy & Traefik Config Viewer for VS Code

Inspect `Caddyfile`, `traefik.yml`, `traefik.yaml` and `traefik.toml` reverse-proxy configurations in VS Code without running Caddy, Traefik, Docker, or making any network requests. Edge proxy files often hide exposed Traefik API dashboards, plain HTTP entrypoints without TLS redirect, `tls internal` or `insecureSkipVerify` overrides, missing upstream health checks, or conflicting host and path rules. This extension parses Caddy and Traefik configs statically in plain JavaScript with zero cloud calls.

![Caddy & Traefik Config Viewer showing host and path route map, middleware chain, TLS and ACME audit, and upstream health summary](images/screenshot.png)

## What it opens

- `Caddyfile` (and `*.Caddyfile`, `*.caddy`) site blocks, global options, snippets, matchers and `reverse_proxy` pools.
- `traefik.yml` and `traefik.yaml` static entryPoints, certificate resolvers, API settings, and dynamic HTTP/TCP routers, middlewares and services.
- `traefik.toml` INI/TOML static and dynamic routing tables.
- Any matching file via the Command Palette or Explorer context menu (Open in Caddy & Traefik Config Viewer).
- Nothing to install, no proxy binary invoked, no cloud or network calls.

## The free part

- Proxy summary bar: shows config format (`Caddyfile`, `Traefik YAML`, or `Traefik TOML`), line count, route count, middleware count, TLS/ACME entry count, upstream pool count, and static findings.
- Host and path route map: lists every site block or router with host rules, path prefixes, entrypoints, TLS status, middleware chain and target service or upstream.
- Middleware chain view: displays declared middlewares and every route that references them, highlighting missing or unused middleware references.
- TLS and ACME audit: summarizes ACME certificate resolvers, email/storage settings, local certificates, and flags insecure TLS or exposed HTTP endpoints.
- Upstream health and load-balancer summary: shows backend server URLs, load balancing policies, and health check paths and intervals.

## The Pro tools, with 1 free try

Pro adds the audit, diff and export steps: generate a Markdown route map, middleware chain, TLS/ACME and upstream health audit for one proxy config or a folder, compare two `Caddyfile` or Traefik configs in Markdown, or export Markdown and CSV route and upstream inventories locally. Your first try of each Pro tool is free. Zovo Pro is USD 19 once, and the team licence is USD 59.

## Why not plain text

Reading a 600-line `Caddyfile` or `traefik.yml` in plain text makes it easy to miss an `api.insecure: true` dashboard, a backend pool without `health_uri` or `healthCheck`, or a router pointing to an undefined middleware. A local visual inspector puts routes, middlewares, TLS settings, upstreams and findings on one screen.

## More tools by Zovo

See full docs and install options at [vscode.zovo.one/extensions/zovo-caddy-traefik-config-viewer/](https://vscode.zovo.one/extensions/zovo-caddy-traefik-config-viewer/), browse all Zovo VS Code extensions at [vscode.zovo.one](https://vscode.zovo.one/), or explore [Zovo Pro](https://vscode.zovo.one/pro/).
