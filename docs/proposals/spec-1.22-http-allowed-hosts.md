# Proposed SPEC 1.22: extra Host values for a loopback HTTP bind

Status: **approved by the owner (2026-11-28) and applied as SPEC 1.22**. Not yet implemented (M30).

## Why

A container reaches a service on the host as `host.docker.internal`. On a loopback bind the server accepts only `localhost`, `127.0.0.1`, `[::1]` and the bound address as `Host` (§2.4), so the request gets 403. Binding a non-loopback address would expose the server to the network.

## Proposed changes

- **§2.4, DNS-rebinding bullet, add:** "`http.allowedHosts` (default empty) lists extra `host:port` values accepted as `Host` **on a loopback bind only**, compared exactly (case-insensitive), for a client that reaches this machine's loopback by another name, such as a container using `host.docker.internal`. No wildcards; the port is required. A non-loopback bind with a non-empty list is refused at startup. The bearer token, Origin check and limits are unchanged."
- **§3.2:** `"http": { "tokenHashes": [], "allowedOrigins": [], "allowedHosts": [] }`.

## Security

Default behaviour doesn't change. DNS rebinding stays blocked: a rebound browser request carries the attacker's host name, which isn't listed. Docker Desktop is expected to let any local container reach the host's loopback this way **[verify at M30]**, so the bearer token is what keeps other containers out.

## Not proposed

- A Host-rewriting proxy container: an extra moving part that defeats the check.
- Running switchboard in Docker with `--behind-proxy`: no code change, but there is no TLS proxy, and the instance credentials would sit in the container's environment.
- A server-side tool allow-list: n8n's "Selected" list plus a read-only server is enough here.

## Connectivity test (M30)

PowerShell. Steps 1 to 4 need no credentials and don't contact an instance.

1. Start n8n and confirm its port is bound to `127.0.0.1`:

   ```powershell
   docker start n8n
   docker port n8n
   ```

2. In one terminal, start a throwaway listener:

   ```powershell
   node -e "require('node:http').createServer((q,r)=>{console.log(q.headers.host);r.end('ok')}).listen(8765,'127.0.0.1')"
   ```

3. In another, call it from the container. Pass: it prints `ok`, and the listener prints `host.docker.internal:8765`.

   ```powershell
   docker exec n8n node -e "fetch('http://host.docker.internal:8765').then(r=>r.text()).then(console.log,e=>console.log(e.cause?.code ?? e.message))"
   ```

4. Confirm the listener is on loopback only (expect `127.0.0.1`), and that another device on the network can't connect:

   ```powershell
   Get-NetTCPConnection -State Listen -LocalPort 8765 | Select-Object LocalAddress, LocalPort
   ```

5. With switchboard in place of the listener: no token → 401; unlisted Host → 403; with the token, the n8n MCP Client node lists tools.
