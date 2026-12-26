# Verification results

Recorded test runs on one machine, newest first. The scripts are described in [Development and tests](../docs/development.md#tests).

## Developer handoff

Date: 11.12.2026.

In Chrome, the baseline and current bundles shared rooms over Raw HTTP, PNG and WebSocket. The current bundle also joined and chatted on the baseline relay. The mixed rooms exercised a delayed checksum and reconnect during a file transfer.

The Nginx suite passed. Two recipients each saved and verified 1,073,741,841 bytes in Raw HTTP and in PNG mode. Chat continued and the observer fetched no chunks. The suite also passed protected-site restart and open-site rejoin. The final combined image reported healthy and passed graceful shutdown.

The standalone browser checks covered a lost attachment reply, a lost Share again reply, receipt counts, withdrawal, and selecting the original file after reload. A different file with matching metadata failed the checksum check. The opt-in remote-download suite passed in Raw, PNG and WebSocket, including confirmation, integrity checks and cleanup.

Rust formatting, Clippy, Vue lint and TypeScript passed. The Rust and Node tests covered room admission, bounded delivery and retry records, maximum profile rosters, transfer limits, and fixed encryption vectors.

The phone and tablet browser tests use Chrome emulation. The baseline and follow-up on physical iPhone and Android devices remain pending.

## Application review

Date: 9.12.2026.

The full application review ran both release suites, which passed, plus extra checks. Two recipients each verified 1,073,741,841 bytes in Raw and PNG modes, and 4,831,838,225 bytes in a separate Raw run. Chat and verified text files also passed in Firefox 159 and WebKit 27.2 over Raw, PNG and WebSocket. All 15 default 256 MiB benchmark cases completed. The published image passed a start from the NAS Compose file. All findings from that review are fixed.

## Performance

Date: 9.12.2026, from the application review.

The setup was one Apple silicon Mac running the Docker container (Nginx and the relay) and two Chrome browsers. Traffic went through Nginx over HTTP/2. No real network was measured yet.

**1 GiB to two people.** Two recipients each saved and verified a 1,073,741,841-byte file at the same time. Raw took 11.3 seconds and PNG 10.3 seconds, about 90 to 100 MiB/s per recipient. The container peaked at 182 MiB.

**256 MiB benchmark.** `scripts/perf.sh` sent the file from one browser to the other. `tc netem` added real delay to the container's traffic. The message time runs from **Send** until the message shows on the other screen.

| Added delay | Raw | PNG | WebSocket | Message, median |
|---|---|---|---|---|
| None | 113.9 MiB/s | 112.4 MiB/s | 116.8 MiB/s | 38 to 43 ms |
| 40 ms | 35.3 MiB/s | 55.1 MiB/s | 48.0 MiB/s | 78 to 88 ms |
| 100 ms | 24.2 MiB/s | 25.5 MiB/s | 24.3 MiB/s | 129 to 146 ms |

Runs with added delay vary. An earlier run measured 40 to 49 MiB/s at 40 ms. In WebSocket mode, file chunks still use HTTPS requests.

## Rust relay

Date: 7.12.2026. This run predates the per-room locks, the memory budgets and the worker-based downloads that followed.

The relay was ported from Java to Rust with the same routes, status codes, messages, limits and wire formats. It was built with Rust 1.100.1 in the Docker build stage and run on Debian 13.8 slim with Nginx 1.31.10 and Google Chrome 158.0.8127.108 on one Apple silicon Mac. Each run used a newly generated file.

`scripts/test.sh` passed. The Rust tests in the build container covered capacity and transfer quotas, parked poll replacement, idempotent retries, bounded retention, reconnect gaps, offer expiry and room cleanup with a controlled clock. They also covered site key rules, concurrent failed sign-ins, cookie renewal through the seven-day cutoff, PNG framing and record authentication. A further check derived the PNG channel key the way the browser does and opened a relay record with it. The client transport checks and both Playwright suites passed against the standalone relay container over direct HTTPS.

`scripts/test-docker.sh` passed through Nginx. Two recipients each saved and independently verified 1,073,741,841 bytes per transport while chat continued, and the observer fetched zero chunks.

- Raw took 20.1 seconds. The relay container used 9.0 MiB at the start and peaked at 19.5 MiB.
- PNG took 23.0 seconds, a PNG-to-Raw ratio of 1.14. The relay container used 17.6 MiB at the start and peaked at 21.8 MiB.
- The memory limit was 384 MiB. The container kept the same start time and restart count throughout the transfers.

After the transfers the test restarted the relay. The previous invite failed and a fresh room opened. Open mode started with the expected warning and applied the per-address room creation limit.
