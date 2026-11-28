# 25 -- DNS sinkhole (ad/tracker blocker): plan

Status (2026-11-28): Stage 1 DONE. 89 tests; 23 mutation checks, 20 caught at first, 3 real gaps found and closed
with new tests (re-run: all 23 caught). Stage 2 (allowlist) DONE same day. 97 tests; 11 allowlist-precedence
mutation checks, 10 caught, 1 equivalent mutant (not a real gap -- see "Stage 2 decisions"). Stage 3 (day-to-day
use on Windows: config, downloaded/hosts-format lists, saved data, admin page, `npm start`) DONE same day. 165
tests; 31 mutation checks on the new code, 30 caught at first, 1 real gap closed with a new test (re-run: all 31
caught). Verified with a real `npm start` on high port 15353 (stub and real 1.1.1.1 upstream), real Ctrl+C,
restart with saved data; the PC's own DNS settings were NOT changed and port 53 was never bound -- see "Stage 3
decisions" #13. See README.md for the full test and mutation tables.

## Why this project

The owner found a paid ad/tracker blocker (Surfshark Adblock) in a Black Friday deals list and realized it is
doing something this repo already half-builds: `15-dns-resolver` parses and forwards DNS. A Pi-hole-style blocker
is the same wire format and the same UDP/TCP transport, aimed at a different job -- not resolving names from the
root down, but relaying everything EXCEPT a blocklist, which it answers itself. It is a natural, small extension
of a project already in this repo, and a good vehicle for the one new idea Stage 1 is really about: caching with
real TTL semantics on top of a proxy that does not fully understand the protocol it is relaying.

## Decisions (one recommendation each)

- **TypeScript on Node 20, zero runtime dependencies**, same toolchain as every other project here. `node:dgram`
  and `node:net` for sockets, same as `15-dns-resolver`. This is a fresh, self-contained implementation -- it does
  not depend on the `15-dns-resolver` package, though it reuses several of that project's PROVEN ideas (the wire
  format basics, the TC-bit-to-TCP retry pattern, the stub-server-on-a-high-port test setup) because those ideas
  are already right, not because the code is shared.

- **Relay forwarded answers as raw bytes; never re-encode them.** This is the single biggest design decision, and
  it is NOT the same choice `15-dns-resolver` makes (that project fully decodes every record type it understands
  and re-encodes a fresh answer for its own stub clients). This proxy only decodes what it needs to make a
  decision (the header, the question, and -- for an upstream's reply -- each answer's name/type/class/ttl, with
  rdata skipped by its length, never interpreted). The reason: an rdata field for a type we do not decode
  (CNAME, NS, MX, SOA, PTR, ...) can itself contain a DNS-compressed name, and a compression pointer is only valid
  relative to the EXACT bytes of the packet it was written into. If we rebuilt a new packet (different header
  bytes, maybe a different question encoding) and copied that rdata in unchanged, any pointer inside it could end
  up pointing at the wrong offset -- silent, hard-to-notice corruption. Relaying the exact upstream bytes (with
  only the 2-byte transaction ID patched for cache hits, and TTL fields decremented in place -- see below, both
  fixed-width integer fields, never touching a name or a pointer) sidesteps this entirely, and happens to make the
  whole project much smaller: there is no need for A/AAAA/NS/CNAME/SOA/MX/TXT/PTR encoders, only a decoder of
  "enough" (see wire.ts's file header for the exact scope cut).

- **Blocklist: a trie over reversed dot-labels, not a Set of domain strings.** Both give the "exact name or any
  subdomain" rule; the question is how cheaply. A Set would need one lookup per ANCESTOR of the query name --
  `isBlocked("x.y.ads.example.com")` builds and hashes `"x.y.ads.example.com"`, then (on a miss) `"y.ads.example.
  com"`, then `"ads.example.com"`, ... -- a fresh string allocation and hash per level, with zero sharing between
  entries even when thousands of them are subdomains of the same tracker domain. The trie walks the query's own
  labels ONE time, one map lookup per label, and every entry that shares a suffix (a real blocklist has huge
  numbers of these -- a thousand subdomains of `doubleclick.net` all share one `net -> doubleclick` path) shares
  the same nodes instead of paying for its own copy of that suffix. Recommended because it is cheaper on exactly
  the input shape (large lists, shared suffixes, deep subdomains) that a real ad/tracker list has.

- **Block response modes: NXDOMAIN or a sinkhole IP (0.0.0.0 default), configurable.** This is Pi-hole's own real
  design debate, not a dressed-up non-choice: NXDOMAIN is the technically correct answer ("this name does not
  exist"), but some client software retries aggressively on NXDOMAIN (treating it as "try again," not "give up"),
  which can turn one blocked ad request into a burst of retries. A sinkhole A record is a lie (the name DOES
  resolve, just to nothing useful), but most clients treat a normal-looking answer as final and do not retry. Pi-
  hole actually ships both as configurable options for exactly this reason, and so does this project -- there is
  no single right answer, which is why it is a setting, not a hardcoded choice. **Sinkholing is only implemented
  for A queries** (see "Not in scope"); every other query type gets NXDOMAIN in both modes.

- **Cache: lazy expiry, no background sweep timer.** Same reasoning this repo already uses for
  `23-password-manager`'s session idle timeout: a sweep needs a timer that runs independently of any request,
  with its own lifecycle (who starts it, who stops it, what clock does it read when nothing is asking a question
  right now) -- real design and testing cost for a benefit this specific cache does not need. An expired entry
  is simply treated as a miss and dropped the next time anything asks for that exact (name, type) again; nothing
  is lost by leaving it in memory a little longer than strictly necessary, and `maxEntries` (oldest-insertion
  evicted first, same technique as `15-dns-resolver`'s cache) bounds the one real risk (an expired-and-never-
  looked-up-again entry sitting there forever).

- **Cached entries are stored as raw bytes PLUS the byte offsets of each answer's TTL field**, so a cache hit can
  hand back TTLs counted down by elapsed time (a client asking 10 seconds into a 300-second TTL gets told 290,
  not a stale 300) -- real resolver behaviour, not just "cache the bytes and reuse them unchanged." This is safe
  specifically because a TTL field is a plain, fixed-position 4-byte integer with no name compression anywhere
  near it, unlike the rdata this project deliberately never touches (see the relay decision above).

- **The ID forwarded to upstream is the client's own, unchanged; concurrent client requests each get their own
  ephemeral socket.** A long-lived resolver socket (like `15-dns-resolver`'s, which serves MANY concurrent
  lookups through shared infrastructure) needs to rewrite IDs to multiplex safely. Here, every forwarded query
  gets a fresh UDP socket that talks to exactly one upstream query and then closes, so there is nothing to
  multiplex and rewriting the ID would only add work for no benefit.

- **Threat model: the upstream is ONE configured, trusted resolver (like 1.1.1.1 for Pi-hole), not the open
  internet's root server swarm.** `15-dns-resolver`'s iterative resolver talks to arbitrary authoritative servers
  it has never talked to before and must defend every UDP query with a random source port AND a random ID
  (Kaminsky-style spoofing defence, documented at length in that project's README). This proxy only ever
  round-trips with the one upstream address it was configured with, the same role 1.1.1.1 or 8.8.8.8 plays for
  Pi-hole -- a genuinely different, narrower threat model, so that defence is not reproduced here. One cheap check
  IS kept (a reply must come from the configured upstream's exact address and port, or it is ignored and we keep
  waiting) because it costs nothing and is still worth having; the ID/QR match on the DECODED reply is checked one
  layer up, in the proxy, and a mismatch there is a SERVFAIL, not a relayed wrong answer.

- **Downstream (client-facing) transport is UDP only; no TCP listener for clients.** The TC-bit-to-TCP-retry
  pattern IS implemented, as required, on the UPSTREAM side (if the upstream truncates its reply, we retry over
  TCP and relay the full answer back over UDP to the client). A downstream client that itself needs to retry over
  TCP against OUR server is not supported -- see "Not in scope." For ad/tracker blocking the answers involved are
  always small (an A record or an empty NXDOMAIN), so this is a low-cost cut, not a risky one.

## Stages

| Stage | What | Status |
|---|---|---|
| 1 | Wire format (header + question decode, minimal answer-TTL decode, small answers we build ourselves); trie blocklist with wildcard subdomains; two block-response modes; UDP-with-TCP-fallback upstream forwarding; TTL cache with lazy expiry and TTL countdown; a real UDP stub server; mutation checks | DONE 2026-11-28 |
| 2 | Allowlist support: a second `BlockList` instance, checked before the blocklist in `SinkholeProxy.handle()`, always wins regardless of specificity; `config/allowlist.txt`; `ProxyStats.allowed`; mutation checks | DONE 2026-11-28 |
| 3 | Day-to-day use on a Windows PC: `config/sinkhole.json` with full validation; blocklist sources (local files + URLs, plain + hosts format) with timeout, offline copies, last-good fallback, periodic refresh, atomic reload; saved user allow/block edits, stats, top blocked, bounded query log (atomic writes, corrupt file = clear error); a 127.0.0.1-only admin page + JSON API with pause; fallback upstreams; `npm start` with graceful Ctrl+C; Windows README; mutation checks | DONE 2026-11-28 |
| 3+ (remaining) | Not scoped. Candidates: auto-start at login (Task Scheduler) and a watchdog, multiple blocklists WITH PRECEDENCE AMONG THEMSELVES, EDNS(0) passthrough, IPv6 (AAAA sinkhole), TCP on the client-facing side, config reload without a restart, LAN mode with an access list, adblock-syntax lists | not started |

## Stage 2 decisions (one recommendation each, 2026-11-28)

- **Data structure: a second `BlockList` instance, not a new class or an allow-mode flag on `BlockList`.**
  `BlockList`'s trie already gives exactly the matching rule an allowlist needs too (exact domain + every
  subdomain), and its `isBlocked()` method is really "does this name match an entry in this list," which is
  equally true whether the list means "block" or "allow" -- the MEANING of a match lives in the caller
  (`SinkholeProxy.handle()`), not in the data structure. Adding a mode flag to `BlockList` itself would make one
  class do two jobs (parsing/trie-walking AND knowing what a match should mean), for zero benefit: the trie code
  does not change at all between the two uses. A second instance is also what makes the "optional, backward
  compatible" requirement trivial -- `allowList` is just `BlockList | undefined`, and `undefined?.isBlocked(...)`
  always reads as "not allowed" without a single branch dedicated to "do we even have an allowlist."

- **Precedence: allowlist wins UNCONDITIONALLY, regardless of which entry is more specific.** This is a real
  choice, not a non-choice -- the more "precise" alternative (compare the depth of the matching allow entry
  against the depth of the matching block entry, most-specific-wins) is also defensible and arguably more
  intuitive. We matched Pi-hole's own documented behavior instead (allowlist always wins, full stop) for two
  reasons: (1) it is what a real operator migrating from Pi-hole would expect, and (2) it is dramatically
  cheaper to implement correctly -- "does the query match the allowlist at all" is the exact same single trie
  walk `isBlocked()` already does, so checking the allowlist first and short-circuiting is enough; a
  most-specific-wins rule would need BOTH tries walked to completion to find each one's deepest matching node,
  then a comparison, which is real additional code (and a real additional way to get it wrong) for behavior
  that is arguably LESS intuitive anyway: a narrow "allow this one subdomain" entry silently losing to a
  deliberately broad block entry someone added later would be a confusing support question, not a feature.
  "Allowlist always wins" is the simpler rule to implement, the simpler rule to explain, and the one real
  precedent (Pi-hole) already uses.

- **File format: `config/allowlist.txt` reuses `parseBlockListText`/`loadBlockListFile` as-is**, no new parsing
  function. The shape is identical (one domain per line, `#`/`;` comments, blank lines skipped) because an
  allowlist and a blocklist are the same kind of object (a list of domains with the same subtree-matching rule)
  used for an opposite purpose -- there is nothing allowlist-specific for a parser to know about.

- **Where the check happens: in `SinkholeProxy.handle()`, before the blocklist check, as one `if`.** The
  allowlist match is computed once (`this.allowList?.isBlocked(name) ?? false`) and the blocklist check is
  skipped entirely (`if (!allowed && this.blockList.isBlocked(name))`) when it is true -- so an allowlisted
  query takes the exact same cache/forward path as any other non-blocked query in Stage 1, with zero duplicated
  logic for "what happens after a query isn't blocked."

- **Stats: yes, `ProxyStats.allowed` is its own counter, incremented alongside (not instead of) `cacheHits` /
  `forwarded`.** `allowed` and `forwarded` answer different operator questions: "how many queries were an
  explicit allowlist override" vs. "how many queries were simply never on the blocklist to begin with." Without
  a separate counter, an operator debugging "is my allowlist entry actually doing anything" has no way to tell
  those two cases apart from the stats alone. An allowlisted query still increments `cacheHits` or `forwarded`
  too (it still goes through the normal cache/forward path) -- `allowed` is additional information, not a
  replacement bucket like `blocked`/`servfail` are.

- **Configuration: `allowList` on `SinkholeProxyOptions` is optional, default `undefined`.** This is the one
  genuinely load-bearing decision for backward compatibility: every Stage 1 test constructs a `SinkholeProxy`
  with no `allowList` at all, and `this.allowList?.isBlocked(name) ?? false` means that code path behaves
  exactly as if the allowlist feature did not exist -- confirmed by running the full Stage 1 suite unmodified
  (see README's test table) and by a dedicated Stage 2 test that builds a proxy with no `allowList` option and
  checks it still blocks/forwards exactly as Stage 1 did.

- **A noted equivalent mutant, not a real gap:** mutating the allowlist lookup from the canonicalized `name` to
  the raw `q.name` (as decoded off the wire, case preserved, trailing dot not stripped) was NOT caught by any
  test. This is not a real bug: `BlockList.isBlocked()`'s own `labelsOf()` helper already lowercases and strips
  one trailing dot internally, so canonicalizing before calling it and not canonicalizing produce identical
  results for every SUPPORTED input. (One unsupported input differs: a name whose last label ends in literal "."
  bytes, e.g. `x.com..`, gets one dot stripped by each helper on the original path but only one in total on the
  mutant path, which then throws on the empty label. Literal "." bytes inside a label are already out of scope --
  see "Not in scope" -- so no test inside the supported input space can distinguish the two.) Recorded here instead of forcing a test that cannot
  exist, per this project's mutation-testing culture: a survivor gets closed with a new test only when the
  mutation actually changes observable behavior.

## Stage 3 decisions (one recommendation each, 2026-11-28)

1. **Start order: answer DNS from local data first, download URL lists afterwards, in the background.** Once
   Windows points at this program, downloading the blocklist needs a DNS lookup that goes through this program.
   Downloading before listening would deadlock (or at best time out) on every start. So `start()` builds the
   lists from local files plus the copies saved by the previous run, starts answering, and only then refreshes.
   Rejected: "download, then listen" (the deadlock); "listen with an empty list, then load everything" (an
   unprotected window on every start for no reason, when the saved copy is right there).

2. **Atomic reload = build a brand-new `BlockList`, then swap one reference (`replaceLists`).** `handle()` reads
   the (blockList, allowList) pair once, synchronously, before its first `await`, so a query is decided against
   one complete pair. The build itself inserts in chunks and yields to the event loop (`buildBlockList`), so a
   100k-domain rebuild does not freeze DNS -- and queries that run during it are answered by the old list.
   Rejected: clearing and refilling the live trie (queries in between see a half-built list -- this is exactly
   what the "atomic reload" test and mutation APP1 check); a lock around `handle()` (needless: JS is
   single-threaded, the only interleaving points are awaits, and the decision has none); building synchronously
   in one go (correct but blocks every DNS answer for the length of the build).

3. **Pause blocking: in scope, in the proxy, lazy, memory-only, 1-1440 minutes.** It is the most-used Pi-hole
   button ("is the blocker why this site is broken?"), and it is small: one `pausedUntil` time read against the
   injected `Clock` on each query (no timer to start or stop -- same lazy-expiry reasoning as the cache). The
   pause is NOT saved: a restart always means "blocking on", which is the safe direction to fail. Rejected:
   swapping in an empty list (it would lose the old list, and make "resume" a rebuild); a setTimeout that flips
   a flag (a timer with its own lifecycle, and untestable without real sleeps).

4. **Two hosts-format rules: only SINK addresses are blocks, and localhost-type names are always skipped.** A
   hosts line `192.168.1.10 nas.home` is a redirect, not a block; treating it as a block would break the very
   name someone mapped on purpose. A hosts list's own header maps `localhost`, `broadcasthost`, `ip6-*` -- blocking
   those would break the PC. Rejected: "any hosts line is a block" (the above); "honour non-sink lines as real
   answers" (that is a local DNS server feature, not a blocker's).

5. **A bad line is skipped and counted, never fatal; but a download with ZERO domains is a failure.** A 100k-line
   list with one odd entry must not be thrown away. But a body that parses to nothing (an HTML error page, a
   captive-portal login page) is almost certainly not the list, and accepting it would silently replace a good
   list with an empty one. That download is treated as failed: the last good copy stays in use AND on disk.

6. **Saved data: three things, two JSON files plus one cached file per URL, each written temp-file-then-rename.**
   `user-lists.json` is written BEFORE an edit takes effect (a failed write = the edit did not happen).
   `stats.json` (counters, top blocked, query log together, so they can never disagree) is flushed every
   `flushSeconds` and on shutdown -- a crash loses at most that interval of STATS, never an edit. Windows can
   briefly refuse a rename (antivirus, indexer holding the file): `EPERM`/`EACCES`/`EBUSY` are retried a few
   times. Rejected: SQLite (a runtime dependency, against the house rule; the data is tiny); writing every query
   to disk (constant disk writes for a counter); append-only log files (unbounded growth unless rotated, more
   code than a ring).

7. **Bounded, by count: query log = ring of `queryLogSize` (default 1000, max 100000); top-blocked = pruned to its
   busiest half when it passes 2000 distinct names.** Both caps are on COUNT, so the file size is bounded no
   matter how long it runs. Rejected: time-based retention ("last 24 h") -- unbounded in a burst, and needs a
   sweep; an exact top-N over all time -- needs every distinct blocked name forever.

8. **A corrupt saved file stops start-up with a `DataFileError` naming the file; it is never overwritten.**
   Silently starting over would wipe someone's allow/block edits without a word, and the next flush would make
   it permanent. Start-up fails BEFORE anything is bound, so "an error means nothing happened" holds there too.

9. **Admin: 127.0.0.1 only (no option), plus Host-header and JSON-content-type checks.** Loopback alone does not
   stop a web page in the same browser from posting to `127.0.0.1:8053`. Requiring `Content-Type:
   application/json` on every POST forces a CORS preflight cross-site (never approved), so a plain HTML form
   cannot reach it; checking `Host` defeats DNS rebinding; a foreign `Origin` is refused outright. No
   login/password: rejected because anyone who can already run code as this user on this PC can edit the data
   files directly, so a password would add friction without adding protection.

10. **Fallback upstreams: tried in order, per query, only after a failure.** With Windows pointed at this
    program, "1.1.1.1 is having a bad minute" becomes "the PC has no internet", so a second upstream is worth
    its few lines. Omitting `fallbackUpstreams` reproduces Stage 1 exactly. Rejected: racing all upstreams in
    parallel (doubles upstream traffic for every query to save time only in the rare failure case); health
    tracking/rotation (state, timers, and tests, for a two-resolver home setup).

11. **Config: one JSON file, every problem reported at once, unknown keys are errors, paths relative to the
    config file.** A typo like `"blocklist"` silently ignored would mean "no blocking" with no hint. JSON
    because `node` parses it with no dependency (a Notepad BOM is tolerated). Rejected: environment variables
    (awkward for lists of URLs); YAML/TOML (a dependency); CLI flags only (nothing to look at later).

12. **Loopback-only DNS listener, IPv4 AND IPv6 (`127.0.0.1` and `::1`) in the example.** Windows needs an IPv6
    DNS server set too, or it keeps the router's IPv6 DNS and bypasses the blocker; that IPv6 server must
    exist, hence `::1`. LAN mode (serving the whole house) is not built: it needs an access list to avoid being
    an open resolver, and this stage's goal is this one PC.

13. **What was verified, and what deliberately was not.** Verified by running it: `npm start` on high port 15353
    against the stub upstream and against the real 1.1.1.1, real UDP queries over 127.0.0.1 and ::1, every admin
    endpoint, a REAL Ctrl+C (sent as a console control event to the npm process's console) -> "stopped cleanly",
    and a restart that came back with the saved data while the list server was down. Not done, on purpose: this
    PC's DNS settings were never changed and port 53 was never bound (the build PC has 0.0.0.0:53 held by the
    Internet Connection Sharing service; see README step 4). The Windows DNS-setting steps in the README are
    therefore instructions, not a recorded run.

14. **Test-infrastructure fix: `StubUpstream.listen(0)` now lets TCP pick the port.** Found while looping the
    suite: a free UDP number could already be taken on TCP, or sit inside a Windows-excluded TCP range
    (`EACCES`). TCP-first plus a retry on collision removed the flake (0 failures in 25 runs, from 4 in 10).
    It changes only how the test stub chooses a port, not any proxy behaviour.

## Not in scope

- **Stage 3 cuts** (see README "Known and NOT handled"): config changes need a restart (lists refresh live); no
  LAN mode; no adblock-syntax (`||x.com^`) or wildcard list entries (skipped and counted); IPv4 upstreams only
  (the transport is `udp4`); the DNS response cache is memory-only; no auto-start at login or watchdog; no
  per-client stats (every client is this PC).
- **AAAA (and every other record type) sinkholing.** Sinkhole mode answers A queries with a configured IPv4
  address; everything else (AAAA, MX, TXT, ...) gets NXDOMAIN in both modes. A real IPv6 sinkhole (`::`) would be
  a small, mechanical addition but was not needed to prove the design.
  Note: this is not Pi-hole's own historical default (which until relatively recently answered AAAA queries for a
  blocked domain with NXDOMAIN regardless of mode) -- we picked the simpler of the two defensible options.
- **No DNS presentation escapes (`\DDD`, `\.`).** A label is kept as a latin1 string (every byte round-trips
  exactly), but a label containing a literal "." byte would be mis-split if re-encoded. Real DNS hostnames never
  do this.
- **No full RR decoding.** Only A/AAAA-shaped rdata is ever BUILT by this project (sinkhole answers); an upstream
  answer's rdata (of any type) is only ever skipped by its length, never interpreted -- see the relay decision
  above for why this is deliberate, not a missing feature.
- **No downstream TCP.** Clients only reach this proxy over UDP (see "Downstream transport" decision above).
- **No anti-spoofing defence against the upstream beyond a source-address check** (no random source port, no
  random query ID baked separately from the client's own). See the threat-model decision above.
- **No negative caching.** An NXDOMAIN or NODATA from upstream (zero answer records) is relayed to the client but
  never cached -- the next identical query asks upstream again. `15-dns-resolver` does implement RFC 2308 negative
  caching (via the response's SOA record); adding it here would be the same idea, not a new design problem, and
  was left out to keep Stage 1 focused on the proxy/cache interaction that is new to this project. One consequence
  worth naming: `proxy.ts` only computes a TTL (`Math.min(...parsed.answers.map(a => a.ttl))`) when
  `parsed.answers.length > 0`. `Math.min()` called with no arguments returns `Infinity` rather than throwing, so
  skipping that guard would not have crashed -- it would have silently cached a zero-answer response as if it had
  an effectively infinite TTL. The guard is there specifically because "no answers" and "nothing to cache" are the
  same condition, not two things to remember separately.
- **No config hot-reload, no multiple blocklists with precedence AMONG THEMSELVES.** (A query log, saved stats and
  an admin page ARE handled as of Stage 3. Allowlist/exceptions ARE handled -- see Stage 2
  above. "Multiple blocklists with precedence" is a different feature: several independently loaded blocklists
  that need their own ordering rule when they disagree with EACH OTHER, not the single allowlist-vs-blocklist
  precedence Stage 2 built.)
- **No rate limiting or other abuse protection** on the proxy's own UDP listener, beyond the loopback-only bind
  guard (same reasoning as `15-dns-resolver`'s stub server: an open resolver with no access control is useful for
  DNS amplification attacks against a third party).
