export { BlockList, loadBlockListFile, parseBlockListText } from "./blocklist.js";
export { ResponseCache, type ResponseCacheOptions } from "./cache.js";
export { ManualClock, systemClock, type Clock } from "./clock.js";
export { SinkholeProxy, type BlockMode, type ProxyStats, type QueryEvent, type QueryOutcome, type SinkholeProxyOptions } from "./proxy.js";
export { AdminServer, HttpError, MAX_PAUSE_MINUTES, type AdminBackend } from "./admin.js";
export { SinkholeApp, type SinkholeAppOptions } from "./app.js";
export { ConfigError, loadConfig, validateConfig, type SinkholeConfig } from "./config.js";
export { DataFileError, readJsonFile, writeFileAtomic } from "./datafile.js";
export { DomainError, isValidDomain, normalizeDomain } from "./domain.js";
export { buildBlockList, type BuildOptions } from "./lists.js";
export { SourceError, SourceSet, downloadFileName, parseListText, type FetchLike, type ParsedList, type SourceSpec, type SourceStatus } from "./sources.js";
export { StatsStore, UserListsStore, type Counters, type ListName, type LogEntry } from "./store.js";
export { SinkholeServer, isLoopback, type SinkholeServerOptions } from "./server.js";
export { StubUpstream, type StubBehavior, type StubCall, type StubUpstreamOptions } from "./stub-upstream.js";
export { TimeoutError, TransportError, forwardQuery, frameTcp, type Endpoint, type ForwardOptions } from "./transport.js";
export {
  CLASS_IN,
  OPCODE_QUERY,
  RCODE,
  TYPE,
  WireError,
  buildQuery,
  canonicalName,
  decodeHeader,
  decodeQuery,
  decodeResponse,
  encodeARecord,
  encodeMessage,
  type AnswerMeta,
  type DecodedQuery,
  type DecodedResponse,
  type Header,
  type Question,
} from "./wire.js";
