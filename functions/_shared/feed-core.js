/**
 * BCyberAware – Live Threat Feed v3 (Cloudflare Workers)
 *
 * Architecture:
 *  - Declarative SOURCE REGISTRY — every source runs with its own timeout,
 *    latency measurement, and error capture (no single slow feed can stall the rest).
 *  - source_health[] telemetry returned to the UI → real LIVE/DOWN status board.
 *  - breaking[] — incident-grade items (<48h, breach/hack/zero-day language) for the ticker.
 *  - stale-while-error: if a refresh collapses (<10 items), the previous good
 *    snapshot is served instead of a broken page.
 *
 * Refresh model:
 *  - A Cron Trigger (every 5 min) rebuilds the snapshot and stores it in Workers KV
 *    (binding FEED_KV). Visitors are served that stored snapshot instantly — no
 *    visitor ever waits on 55 upstream feeds.
 *  - If KV is not bound, or the stored snapshot is too old (cron unhealthy), requests
 *    fall back to building the snapshot live, exactly as before.
 */

import { jsonResponse } from "./http.js";
import { prepareStories, scoreAndAdvise } from "./intel-core.js";
import { publishToTelegram, channelUrl, telegramConfigured, telegramStatus, checkTelegram } from "./telegram-core.js";

const CACHE    = { sources: {} };
const CACHE_MS = 2 * 60 * 1000; // assembled snapshot; individual sources keep longer TTLs below
const FETCH_TIMEOUT_MS = 9000;
// Hard cap for one source end-to-end (some chain two requests). Keeps the whole
// refresh well inside the 30-second limit Cloudflare gives sub-hourly Cron Triggers.
const SOURCE_DEADLINE_MS = 12000;
const withDeadline = (promise, ms) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("timeout")), ms);
  promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});
// ── Durable storage (Workers KV) ──────────────────────────────────────────────
const KV_SNAPSHOT = "feed:snapshot:v1";   // assembled payload served to visitors
const KV_SOURCES  = "feed:sources:v1";    // per-source cache carried between cron runs
const KV_HISTORY  = "feed:history:v1";    // daily aggregate counts (90 days)
const SNAPSHOT_MAX_AGE_MS = 20 * 60 * 1000; // older than this → cron is unhealthy, build live
const MEMO_MS      = 45 * 1000;             // per-isolate memo of the KV snapshot
const BRIEF_TTL_MS = 30 * 60 * 1000;        // AI summary regenerated at most every 30 min
const HISTORY_DAYS = 90;
const kv = env => env?.FEED_KV || null;
// Cloudflare free Workers allow 50 subrequests per invocation. With 55 sources a
// full parallel refresh dies at the cap and the same feeds stay DOWN forever.
// Instead: keep a per-source cache and refresh only the stalest/highest-priority
// slice each request — every source stays live, news stays minutes-fresh.
const FETCH_SLOTS = 28;
const SOURCE_TTL = { news: 12 * 60 * 1000, social: 10 * 60 * 1000, advisory: 30 * 60 * 1000, exploit: 30 * 60 * 1000 };
const REFRESH_FIRST = ["cisa_kev", "ghsa", "thn", "bleeping", "secweek", "register", "secaffairs", "therecord", "darkreading", "helpnet", "gbhackers", "certin", "nvd", "cisa_alerts"];

// Eligible on each scheduled tick, allowing for slight cron jitter.
// Keep the same shared source cache and overall request ceiling.
const FAST_FEEDS = new Set(["cisa_kev", "cisa_alerts", "certin", "ghsa", "thn", "bleeping", "therecord", "secweek"]);
export function sourceRefreshMs(src) {
  return FAST_FEEDS.has(src.key) ? 270000 : (SOURCE_TTL[src.cat] || 20 * 60 * 1000);
}

function sourcePriority(src) {
  const i = REFRESH_FIRST.indexOf(src.key);
  if (i >= 0) return 200 - i;
  if (src.cat === "news") return 80;
  if (src.cat === "social") return 70;
  return 50;
}

const UA = { "User-Agent": "Mozilla/5.0 (compatible; BCyberAware/3.0; +https://advisory.bcyberaware.co.in)" };

// ── Resilient fetch with per-source timeout ───────────────────────────────────
async function fetchWithTimeout(url, ms = FETCH_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort("timeout"), ms);
  try {
    return await fetch(url, { headers: UA, signal: ctrl.signal, redirect: "follow" });
  } finally {
    clearTimeout(t);
  }
}

// ── Source registry ───────────────────────────────────────────────────────────
// cat: advisory | exploit | news   ·  fn returns normalized item[]
const SOURCES = [
  { key: "cisa_kev",     name: "CISA KEV",               flag: "🇺🇸", cat: "advisory", fn: fetchCISAKEV },
  { key: "cisa_alerts",  name: "CISA Alerts",            flag: "🇺🇸", cat: "advisory", fn: fetchCISAAlerts },
  { key: "nvd",          name: "NVD / CVE.org",          flag: "🌐", cat: "advisory", fn: fetchNVDCritical },
  { key: "ghsa",         name: "GitHub Advisory (GHSA)", flag: "🐙", cat: "advisory", fn: fetchGitHubAdvisories },
  { key: "certin",       name: "CERT-In (India)",        flag: "🇮🇳", cat: "advisory", fn: fetchCERTIn },
  { key: "ncsc_uk",      name: "NCSC UK",                flag: "🇬🇧", cat: "advisory", fn: () => rss("https://www.ncsc.gov.uk/api/1/services/v1/news-rss-feed.xml", { id_prefix: "NCSC-UK", source: "NCSC UK", source_url: "https://www.ncsc.gov.uk", source_color: "#003078", source_flag: "🇬🇧", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["GB"] }) },
  { key: "cert_eu",      name: "CERT-EU",                flag: "🇪🇺", cat: "advisory", fn: () => rss("https://cert.europa.eu/publications/security-advisories-rss", { id_prefix: "CERTEU", source: "CERT-EU", source_url: "https://cert.europa.eu", source_color: "#003399", source_flag: "🇪🇺", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["DE", "FR", "NL", "IT", "ES"] }) },
  { key: "jpcert",       name: "JPCERT/CC (Japan)",      flag: "🇯🇵", cat: "advisory", fn: () => rss("https://www.jpcert.or.jp/english/rss/jpcert-en.rdf", { id_prefix: "JPCERT", source: "JPCERT/CC", source_url: "https://www.jpcert.or.jp/english/", source_color: "#bc002d", source_flag: "🇯🇵", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 10, countries: ["JP", "SG", "KR"] }) },
  { key: "cis_adv",      name: "CIS Security Advisories",flag: "🛡️", cat: "advisory", fn: () => rss("https://www.cisecurity.org/feed/advisories", { id_prefix: "CIS", source: "CIS Advisories", source_url: "https://www.cisecurity.org/advisory", source_color: "#005a9c", source_flag: "🛡️", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["US", "CA", "GB", "AE"] }) },
  { key: "cisco_psirt",  name: "Cisco PSIRT",            flag: "🛡️", cat: "advisory", fn: () => rss("https://sec.cloudapps.cisco.com/security/center/psirtrss20/CiscoSecurityAdvisory.xml", { id_prefix: "CISCO", source: "Cisco PSIRT", source_url: "https://sec.cloudapps.cisco.com/security/center/publicationListing.x", source_color: "#049fd9", source_flag: "🛡️", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["US", "GB", "DE", "AE", "SA", "IN"] }) },
  { key: "pan_psirt",    name: "Palo Alto PSIRT",        flag: "🔥", cat: "advisory", fn: () => rss("https://security.paloaltonetworks.com/rss.xml", { id_prefix: "PANSA", source: "Palo Alto PSIRT", source_url: "https://security.paloaltonetworks.com", source_color: "#fa582d", source_flag: "🔥", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["US", "GB", "AE", "SA", "IN"] }) },
  { key: "forti_psirt",  name: "FortiGuard PSIRT",       flag: "🧱", cat: "advisory", fn: () => rss("https://www.fortiguard.com/rss/ir.xml", { id_prefix: "FGIR", source: "FortiGuard PSIRT", source_url: "https://www.fortiguard.com/psirt", source_color: "#ee3124", source_flag: "🧱", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["US", "GB", "DE", "AE", "SA", "IN"] }) },
  { key: "ms_security",  name: "Microsoft Security",     flag: "🇺🇸", cat: "advisory", fn: () => rss("https://www.microsoft.com/en-us/security/blog/feed/", { id_prefix: "MSSEC", source: "Microsoft Security", source_url: "https://www.microsoft.com/en-us/security/blog/", source_color: "#0078d4", source_flag: "🇺🇸", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 10, countries: ["US", "GB", "DE", "AE", "SA", "IN"] }) },
  { key: "cccs_ca",      name: "CCCS (Canada)",          flag: "🇨🇦", cat: "advisory", fn: () => rss("https://www.cyber.gc.ca/api/cccs/atom/v1/get?feed=alerts_advisories&lang=en", { id_prefix: "CCCS", source: "CCCS (Canada)", source_url: "https://www.cyber.gc.ca/en/alerts-advisories", source_color: "#d52b1e", source_flag: "🇨🇦", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 12, countries: ["CA", "US", "GB"] }) },
  { key: "cert_fr",      name: "CERT-FR (France)",       flag: "🇫🇷", cat: "advisory", fn: () => rss("https://cert.cyber.gouv.fr/feed/", { id_prefix: "CERTFR", source: "CERT-FR", source_url: "https://cert.cyber.gouv.fr", source_color: "#000091", source_flag: "🇫🇷", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 10, countries: ["FR", "DE", "BE"] }) },

  { key: "exploitdb",    name: "Exploit-DB",             flag: "⚡", cat: "exploit", fn: () => rss("https://www.exploit-db.com/rss.xml", { id_prefix: "EDBID", source: "Exploit-DB", source_url: "https://www.exploit-db.com", source_color: "#cc0000", source_flag: "⚡", category: "exploit", default_sev: "HIGH", exploit_wild: true, limit: 20, countries: ["US", "RU", "CN"] }) },
  { key: "zdi",          name: "ZDI 0-Day Pipeline",     flag: "🧨", cat: "exploit", fn: () => rss("https://www.zerodayinitiative.com/rss/upcoming/", { id_prefix: "ZDI", source: "ZDI 0-Day Pipeline", source_url: "https://www.zerodayinitiative.com/advisories/upcoming/", source_color: "#d32f2f", source_flag: "🧨", category: "exploit", default_sev: "HIGH", exploit_wild: false, limit: 20, countries: ["US", "GB", "DE", "JP"] }) },

  { key: "thn",          name: "The Hacker News",        flag: "📰", cat: "news", fn: () => rss("https://feeds.feedburner.com/TheHackersNews", { id_prefix: "THN", source: "The Hacker News", source_url: "https://thehackernews.com", source_color: "#e91e63", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 15, countries: ["US", "CN", "RU", "IR"] }) },
  { key: "bleeping",     name: "Bleeping Computer",      flag: "📰", cat: "news", fn: () => rss("https://www.bleepingcomputer.com/feed/", { id_prefix: "BC", source: "Bleeping Computer", source_url: "https://www.bleepingcomputer.com", source_color: "#2196f3", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 15, countries: ["US", "RU", "CN"] }) },
  { key: "therecord",    name: "The Record",             flag: "🎙️", cat: "news", fn: () => rss("https://therecord.media/feed", { id_prefix: "TRECORD", source: "The Record", source_url: "https://therecord.media", source_color: "#111827", source_flag: "🎙️", category: "news", default_sev: "HIGH", limit: 12, countries: ["US", "RU", "CN", "UA"] }) },
  { key: "cyberscoop",   name: "CyberScoop",             flag: "📰", cat: "news", fn: () => rss("https://cyberscoop.com/feed/", { id_prefix: "CSCOOP", source: "CyberScoop", source_url: "https://cyberscoop.com", source_color: "#00b0ff", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 10, countries: ["US"] }) },
  { key: "secaffairs",   name: "Security Affairs",       flag: "📰", cat: "news", fn: () => rss("https://securityaffairs.com/feed", { id_prefix: "SECAFF", source: "Security Affairs", source_url: "https://securityaffairs.com", source_color: "#263238", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 12, countries: ["US", "GB", "IT", "RU", "CN"] }) },
  { key: "hackread",     name: "HackRead",               flag: "📰", cat: "news", fn: () => rss("https://hackread.com/feed/", { id_prefix: "HREAD", source: "HackRead", source_url: "https://hackread.com", source_color: "#37474f", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 10, countries: ["US", "GB", "PK", "IN"] }) },
  { key: "register",     name: "The Register Security",  flag: "🇬🇧", cat: "news", fn: () => rss("https://www.theregister.com/security/headlines.atom", { id_prefix: "ELREG", source: "The Register", source_url: "https://www.theregister.com/security/", source_color: "#ff0000", source_flag: "🇬🇧", category: "news", default_sev: "MEDIUM", limit: 12, countries: ["GB", "US"] }) },
  { key: "sans",         name: "SANS ISC",               flag: "🔍", cat: "news", fn: () => rss("https://isc.sans.edu/rssfeed.xml", { id_prefix: "SANS", source: "SANS ISC", source_url: "https://isc.sans.edu", source_color: "#ff9800", source_flag: "🔍", category: "news", default_sev: "MEDIUM", limit: 12, countries: ["US"] }) },
  { key: "secweek",      name: "SecurityWeek",           flag: "📰", cat: "news", fn: () => rss("https://feeds.feedburner.com/securityweek", { id_prefix: "SECWK", source: "SecurityWeek", source_url: "https://www.securityweek.com", source_color: "#1565c0", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 12, countries: ["US", "CN", "RU", "IR"] }) },
  { key: "krebs",        name: "Krebs on Security",      flag: "📰", cat: "news", fn: () => rss("https://krebsonsecurity.com/feed/", { id_prefix: "KREBS", source: "Krebs on Security", source_url: "https://krebsonsecurity.com", source_color: "#4a148c", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "RU", "CN"] }) },
  { key: "talos",        name: "Cisco Talos",            flag: "🛡️", cat: "news", fn: () => rss("https://blog.talosintelligence.com/rss/", { id_prefix: "TALOS", source: "Cisco Talos", source_url: "https://blog.talosintelligence.com", source_color: "#049fd9", source_flag: "🛡️", category: "news", default_sev: "HIGH", limit: 12, countries: ["US", "GB", "DE", "AE", "SA"] }) },
  { key: "unit42",       name: "Unit 42 (Palo Alto)",    flag: "🔬", cat: "news", fn: () => rss("https://unit42.paloaltonetworks.com/feed/", { id_prefix: "UNIT42", source: "Unit 42", source_url: "https://unit42.paloaltonetworks.com", source_color: "#fa582d", source_flag: "🔬", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB", "AE", "SA"] }) },
  { key: "checkpoint",   name: "Check Point Research",   flag: "🔬", cat: "news", fn: () => rss("https://research.checkpoint.com/feed/", { id_prefix: "CPR", source: "Check Point Research", source_url: "https://research.checkpoint.com", source_color: "#e8308a", source_flag: "🔬", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "IL", "GB", "AE"] }) },
  { key: "crowdstrike",  name: "CrowdStrike Threat Intel",flag: "🦅", cat: "news", fn: () => rss("https://www.crowdstrike.com/en-us/blog/feed", { id_prefix: "CRWD", source: "CrowdStrike", source_url: "https://www.crowdstrike.com/en-us/blog/", source_color: "#e01f27", source_flag: "🦅", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB", "DE", "AE", "IN"] }) },
  { key: "mandiant",     name: "Mandiant (Google Cloud)",flag: "🔥", cat: "news", fn: () => rss("https://cloudblog.withgoogle.com/topics/threat-intelligence/rss/", { id_prefix: "MNDT", source: "Mandiant", source_url: "https://cloud.google.com/blog/topics/threat-intelligence", source_color: "#ea4335", source_flag: "🔥", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "CN", "RU", "IR", "KP"] }) },
  { key: "sophos",       name: "Sophos X-Ops",           flag: "🛡️", cat: "news", fn: () => rss("https://news.sophos.com/en-us/category/threat-research/feed/", { id_prefix: "SOPHOS", source: "Sophos X-Ops", source_url: "https://news.sophos.com/en-us/category/threat-research/", source_color: "#005bc8", source_flag: "🛡️", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB", "IN", "AE"] }) },
  { key: "rapid7",       name: "Rapid7 Emergent Threats",flag: "🚀", cat: "news", fn: () => rss("https://blog.rapid7.com/rss/", { id_prefix: "R7", source: "Rapid7", source_url: "https://www.rapid7.com/blog/", source_color: "#e85d00", source_flag: "🚀", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB", "DE"] }) },
  { key: "darkreading",  name: "Dark Reading",           flag: "📰", cat: "news", fn: () => rss("https://www.darkreading.com/rss.xml", { id_prefix: "DARKRD", source: "Dark Reading", source_url: "https://www.darkreading.com", source_color: "#c62828", source_flag: "📰", category: "news", default_sev: "HIGH", limit: 12, countries: ["US", "GB", "DE"] }) },
  { key: "securelist",   name: "Kaspersky Securelist",   flag: "🔬", cat: "news", fn: () => rss("https://securelist.com/feed/", { id_prefix: "SECLIST", source: "Securelist (Kaspersky)", source_url: "https://securelist.com", source_color: "#006d5c", source_flag: "🔬", category: "news", default_sev: "HIGH", limit: 10, countries: ["RU", "US", "GB", "DE"] }) },
  { key: "welivesec",    name: "ESET WeLiveSecurity",    flag: "🛡️", cat: "news", fn: () => rss("https://www.welivesecurity.com/en/rss/feed/", { id_prefix: "ESET", source: "ESET WeLiveSecurity", source_url: "https://www.welivesecurity.com", source_color: "#0094d2", source_flag: "🛡️", category: "news", default_sev: "HIGH", limit: 10, countries: ["SK", "US", "GB", "DE"] }) },
  { key: "sentinellabs", name: "SentinelLABS",           flag: "🔬", cat: "news", fn: () => rss("https://www.sentinelone.com/labs/feed/", { id_prefix: "S1LABS", source: "SentinelLABS", source_url: "https://www.sentinelone.com/labs/", source_color: "#6a0dad", source_flag: "🔬", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB", "IL"] }) },
  { key: "watchtowr",    name: "watchTowr Labs",         flag: "🧨", cat: "news", fn: () => rss("https://labs.watchtowr.com/rss/", { id_prefix: "WTOWR", source: "watchTowr Labs", source_url: "https://labs.watchtowr.com", source_color: "#ff3d00", source_flag: "🧨", category: "news", default_sev: "HIGH", exploit_wild: true, limit: 8, countries: ["SG", "US", "GB"] }) },
  { key: "tenable",      name: "Tenable Research",       flag: "🧿", cat: "news", fn: () => rss("https://www.tenable.com/blog/feed", { id_prefix: "TENBL", source: "Tenable Research", source_url: "https://www.tenable.com/blog", source_color: "#00263e", source_flag: "🧿", category: "news", default_sev: "HIGH", limit: 10, countries: ["US", "GB"] }) },
  { key: "gbhackers",    name: "GBHackers",              flag: "📰", cat: "news", fn: () => rss("https://gbhackers.com/feed/", { id_prefix: "GBH", source: "GBHackers", source_url: "https://gbhackers.com", source_color: "#1b5e20", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 10, countries: ["US", "IN"] }) },
  { key: "p0",           name: "Google Project Zero",    flag: "🔬", cat: "news", fn: () => rss("https://googleprojectzero.blogspot.com/feeds/posts/default", { id_prefix: "P0", source: "Google Project Zero", source_url: "https://googleprojectzero.blogspot.com", source_color: "#4285f4", source_flag: "🔬", category: "news", default_sev: "HIGH", exploit_wild: true, limit: 8, countries: ["US", "GB"] }) },
  { key: "malwarebytes", name: "Malwarebytes Labs",      flag: "📰", cat: "news", fn: () => rss("https://www.malwarebytes.com/blog/feed/index.xml", { id_prefix: "MBAM", source: "Malwarebytes Labs", source_url: "https://www.malwarebytes.com/blog", source_color: "#0d47a1", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 10, countries: ["US", "GB"] }) },
  { key: "helpnet",      name: "Help Net Security",      flag: "📰", cat: "news", fn: () => rss("https://www.helpnetsecurity.com/feed/", { id_prefix: "HNS", source: "Help Net Security", source_url: "https://www.helpnetsecurity.com", source_color: "#1565c0", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 12, countries: ["US", "GB", "DE"] }) },
  { key: "infosecmag",   name: "Infosecurity Magazine",  flag: "📰", cat: "news", fn: () => rss("https://www.infosecurity-magazine.com/rss/news/", { id_prefix: "INFOSEC", source: "Infosecurity Magazine", source_url: "https://www.infosecurity-magazine.com", source_color: "#004d40", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 10, countries: ["US", "GB", "DE"] }) },
  { key: "schneier",     name: "Schneier on Security",   flag: "📰", cat: "news", fn: () => rss("https://www.schneier.com/feed/atom/", { id_prefix: "SCHNEIER", source: "Schneier on Security", source_url: "https://www.schneier.com", source_color: "#5d4037", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 8, countries: ["US"] }) },
  { key: "ars",          name: "Ars Technica Security",  flag: "📰", cat: "news", filtered: true, fn: fetchArsTechnica },
  { key: "telegram",     name: "Telegram: DarkFeed",     flag: "📡", cat: "news", fn: fetchTelegramDarkFeed },
  { key: "hindu",        name: "The Hindu Tech",         flag: "🇮🇳", cat: "news", filtered: true, fn: fetchTheHindu },
  { key: "econtimes",    name: "Economic Times IT",      flag: "🇮🇳", cat: "news", filtered: true, fn: fetchEconomicTimes },

  // ── Social / community intelligence (all free public APIs — no keys) ──
  { key: "infosec_exchange", name: "infosec.exchange (Mastodon)", flag: "🐘", cat: "social", filtered: true, fn: fetchInfosecExchange },
  { key: "mastodon_tag",     name: "Mastodon #cybersecurity",     flag: "🐘", cat: "social", fn: () => rss("https://mastodon.social/tags/cybersecurity.rss", { id_prefix: "MSTDN", source: "Mastodon #cybersecurity", source_url: "https://mastodon.social/tags/cybersecurity", source_color: "#6364ff", source_flag: "🐘", category: "social", default_sev: "LOW", limit: 15, countries: ["US", "DE", "GB"] }) },
  { key: "bluesky",          name: "Bluesky",                     flag: "🦋", cat: "social", fn: fetchBluesky },
  { key: "hn",               name: "Hacker News (YC)",            flag: "🟠", cat: "social", filtered: true, fn: fetchHackerNewsYC },
  { key: "reddit_netsec",    name: "Reddit r/netsec",             flag: "👽", cat: "social", fn: () => rss("https://www.reddit.com/r/netsec/.rss", { id_prefix: "RNETSEC", source: "Reddit r/netsec", source_url: "https://www.reddit.com/r/netsec/", source_color: "#ff4500", source_flag: "👽", category: "social", default_sev: "LOW", limit: 15, countries: ["US"] }) },
];

// ── Live context for the AI Threat Analyst (compact, token-budgeted) ──────────
export function getFeedContext(maxChars = 6000) {
  const d = CACHE.feed?.data;
  if (!d) return null;
  const line = a => `- [${a.severity}] ${a.title}${a.cve_ids?.length ? " (" + a.cve_ids.slice(0, 2).join(", ") + ")" : ""} — ${a.source}, ${a.date}${a.exploit_in_wild ? " · EXPLOITED IN WILD" : ""}${a.threat_actor ? " · " + a.threat_actor : ""}`;
  const top = [...(d.advisories || []), ...(d.exploits || []), ...(d.news || [])]
    .filter(a => (a.priority?.score || 0) >= 50)
    .sort((x, y) => y.priority.score - x.priority.score).slice(0, 8);
  const sections = [
    ["TOP PRIORITIES (BCyberAware score 0-100, with the evidence behind it)", top.map(a => `- [${a.priority.score} ${a.priority.label}] ${a.title}${a.cve_ids?.length ? " (" + a.cve_ids.slice(0, 2).join(", ") + ")" : ""} — ${a.source}. Why: ${a.priority.reasons.slice(0, 4).join("; ")}`)],
    ["BREAKING (last 48h)", (d.breaking || []).slice(0, 8).map(b => `- ${b.title} — ${b.source}`)],
    ["TOP ADVISORIES", (d.advisories || []).slice(0, 14).map(line)],
    ["EXPLOITS / 0-DAY PIPELINE", (d.exploits || []).slice(0, 8).map(line)],
    ["SECURITY NEWS", (d.news || []).slice(0, 14).map(a => `- ${a.title} — ${a.source}, ${a.date}`)],
    ["COMMUNITY CHATTER (social, unverified)", (d.social || []).slice(0, 6).map(a => `- ${a.title} — ${a.source}`)],
    ["THREAT HEATMAP (top countries)", [(d.heatmap || []).slice(0, 6).map(h => `${h.name} ${h.score}pts/${h.level}`).join(" · ")]],
  ];
  let out = `Feed snapshot: ${d.fetched_at_human} · ${d.sources_live}/${d.sources_total} sources live\n`;
  for (const [title, lines] of sections) {
    const block = `\n## ${title}\n${lines.join("\n")}\n`;
    if (out.length + block.length > maxChars) break;
    out += block;
  }
  return out;
}

// ── Main handler ──────────────────────────────────────────────────────────────
const SHARED_KEY = "https://bcyberaware-internal.cache/feed-sources-v1";
const edgeCache = () => (typeof caches !== "undefined" && caches.default) || null;

const mergeSources = shared => {
  for (const [key, row] of Object.entries(shared || {})) {
    if (!CACHE.sources[key] || CACHE.sources[key].ts < row.ts) CACHE.sources[key] = row;
  }
};

async function loadSharedSources(env) {
  // KV is global and survives isolate restarts; the edge cache is per-datacentre
  const store = kv(env);
  if (store) {
    try { mergeSources(await store.get(KV_SOURCES, { type: "json" })); } catch {}
  }
  const c = edgeCache();
  if (!c) return;
  try {
    const r = await c.match(SHARED_KEY);
    if (r) mergeSources(await r.json());
  } catch {}
}

async function saveSharedSources(env, persist = false) {
  const body = JSON.stringify(CACHE.sources);
  // Only the scheduled refresh writes to KV (bounded writes/day on the free plan)
  const store = persist ? kv(env) : null;
  if (store) { try { await store.put(KV_SOURCES, body); } catch {} }
  const c = edgeCache();
  if (!c) return;
  try {
    await c.put(SHARED_KEY, new Response(body, {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=86400" },
    }));
  } catch {}
}

const adoptSnapshot = (snap, now = Date.now()) => {
  if (!snap?.advisories) return false;
  if (!CACHE.feed || (snap.fetched_at || 0) >= CACHE.feed.ts) CACHE.feed = { ts: snap.fetched_at || now, data: snap };
  CACHE.feed.loaded = now;
  return true;
};

async function loadKvSnapshot(env) {
  const store = kv(env);
  if (!store) return null;
  try { return await store.get(KV_SNAPSHOT, { type: "json", cacheTtl: 60 }); } catch { return null; }
}

const FEED_KEY = "https://bcyberaware-internal.cache/feed-snapshot-v1";

export async function loadSharedFeed(env) {
  const now = Date.now();
  if (CACHE.feed?.data && CACHE.feed.loaded && (now - CACHE.feed.loaded) < MEMO_MS) return CACHE.feed.data;
  if (adoptSnapshot(await loadKvSnapshot(env), now)) return CACHE.feed.data;
  if (CACHE.feed?.data) return CACHE.feed.data;
  const c = edgeCache();
  if (!c) return null;
  try {
    const r = await c.match(FEED_KEY);
    if (!r) return null;
    const data = await r.json();
    if (data?.advisories) CACHE.feed = { ts: data.fetched_at || Date.now(), data };
    return CACHE.feed?.data || null;
  } catch { return null; }
}

async function saveSharedFeed(payload) {
  const c = edgeCache();
  if (!c) return;
  try {
    await c.put(FEED_KEY, new Response(JSON.stringify(payload), {
      headers: { "content-type": "application/json", "cache-control": "public, max-age=7200" },
    }));
  } catch {}
}

export async function handleFeedRequest(request, env) {
  const url    = new URL(request.url);
  const action = url.searchParams.get("action");
  const bust   = url.searchParams.get("bust") === "1";

  if (action === "brief") { await loadSharedFeed(env); return handleBrief(env); }
  if (action === "history") return handleHistory(env);
  if (action === "status") return handleStatus(env);
  if (action !== "feed") return jsonResponse({ error: "Unknown action" }, 400);

  try {
    const now = Date.now();
    if (!bust) {
      // 1. Per-isolate memo of the stored snapshot
      if (CACHE.feed?.loaded && (now - CACHE.feed.loaded) < MEMO_MS)
        return jsonResponse({ ...CACHE.feed.data, from_cache: true });
      // 2. Snapshot kept fresh by the scheduled refresh (the normal path)
      const snap = await loadKvSnapshot(env);
      if (snap?.advisories && (now - (snap.fetched_at || 0)) < SNAPSHOT_MAX_AGE_MS) {
        adoptSnapshot(snap, now);
        return jsonResponse({ ...CACHE.feed.data, from_cache: true });
      }
      // Stored snapshot exists but is too old: keep it only as a fallback baseline
      if (snap?.advisories && !CACHE.feed) CACHE.feed = { ts: snap.fetched_at || 0, data: snap };
      // 3. No KV / cron unhealthy → short in-memory cache, then build live below
      if (CACHE.feed && (now - CACHE.feed.ts) < CACHE_MS)
        return jsonResponse({ ...CACHE.feed.data, from_cache: true });
    }

    const { payload, healthy } = await buildSnapshot(env, { now, bust, persist: false });
    if (!healthy && CACHE.feed)
      return jsonResponse({ ...CACHE.feed.data, from_cache: true, degraded: true });

    // A live build never has a fresher AI brief than the stored one — carry it forward
    carryAiDetails(payload, CACHE.feed?.data);
    payload.ai_details_visible = aiDetailsVisible(env);
    payload.telegram_url = channelUrl(env);
    const prevBrief = CACHE.feed?.data?.brief;
    if (!payload.brief && prevBrief && (now - (prevBrief.generated_at || 0)) < 2 * BRIEF_TTL_MS) payload.brief = prevBrief;
    CACHE.feed = { ts: now, data: payload };
    await saveSharedFeed(payload);
    return jsonResponse(payload);

  } catch (e) {
    if (CACHE.feed) return jsonResponse({ ...CACHE.feed.data, from_cache: true, degraded: true });
    return jsonResponse({ error: e.message }, 500);
  }
}

// ── Scheduled refresh (Cron Trigger) ──────────────────────────────────────────
// Rebuilds the snapshot, refreshes the AI brief, and persists both to KV so every
// visitor (in every datacentre) gets a ready-made feed.
export async function runScheduledRefresh(env) {
  const now   = Date.now();
  const store = kv(env);

  // Previous snapshot: fallback if this refresh collapses + AI brief carry-forward
  let prev = null;
  if (store) { try { prev = await store.get(KV_SNAPSHOT, { type: "json" }); } catch {} }
  if (prev?.advisories) adoptSnapshot(prev, now);

  const { payload, healthy } = await buildSnapshot(env, { now, bust: false, persist: true });
  // Never store a collapsed snapshot: visitors keep the previous good one, or (if there
  // is none yet) fall back to a live build.
  if (!healthy) return { ok: false, reason: prev?.advisories ? "refresh collapsed — kept previous snapshot" : "refresh collapsed — nothing stored" };

  payload.scheduled = true;
  payload.refresh_ms = Date.now() - now;
  CACHE.feed = { ts: now, data: payload, loaded: now };

  // Carry the current AI summary forward; if the AI has been unavailable for hours,
  // show no summary rather than an outdated one.
  const prevBrief = prev?.brief || null;
  if (prevBrief && (now - (prevBrief.generated_at || 0)) < 6 * 60 * 60 * 1000) payload.brief = prevBrief;
  carryAiDetails(payload, prev);
  payload.ai_details_visible = aiDetailsVisible(env);
  payload.telegram_url = channelUrl(env);

  // Daily history row, refreshed once an hour (one extra KV write per hour)
  const hour = new Date(now).toISOString().slice(0, 13);
  const recordNow = prev?.history_hour !== hour;
  payload.history_hour = hour;

  // Persist BEFORE the (slower, optional) AI call so a slow model can never cost us the refresh
  let stored = false, storeError = null;
  if (store) {
    try { await store.put(KV_SNAPSHOT, JSON.stringify(payload)); stored = true; }
    catch (e) { storeError = String(e?.message || e).slice(0, 120); }
    if (stored && recordNow) { try { await recordHistory(store, payload, now); } catch {} }
  }
  await saveSharedFeed(payload);

  // Telegram channel: new ACT NOW alerts + the 09:00 IST morning brief (no-op until configured)
  let telegram = null;
  if (stored) telegram = await publishToTelegram(env, payload, store, now).catch(e => ({ error: String(e?.message || e).slice(0, 160) }));

  // Optional AI work, strictly time-boxed (sub-hourly Cron Triggers get 30 seconds in total)
  let briefRefreshed = false, detailsAdded = 0;
  const elapsed = () => Date.now() - now;
  if (env?.AI && elapsed() < AI_PHASE_START_LIMIT_MS) {
    if (!prevBrief || (now - (prevBrief.generated_at || 0)) > BRIEF_TTL_MS) {
      const fresh = await withDeadline(generateBrief(env, payload), 6000).catch(() => null);
      if (fresh) { payload.brief = fresh; briefRefreshed = true; }
    }
    const todo = [...payload.advisories, ...payload.exploits, ...payload.news]
      .filter(a => a.action && !a.action.ai && (a.action.ai_failed || 0) < 2)
      .sort((x, y) => (y.priority?.score || 0) - (x.priority?.score || 0))
      .slice(0, AI_DETAILS_PER_RUN);
    for (const item of todo) {
      if (elapsed() > AI_PHASE_END_LIMIT_MS) break;
      const ai = await withDeadline(generateActionDetail(env, item), 4000).catch(() => null);
      if (ai) { item.action.ai = ai; detailsAdded++; }
      else item.action.ai_failed = (item.action.ai_failed || 0) + 1; // two attempts, then stop trying
    }
    if ((briefRefreshed || todo.length) && store) { try { await store.put(KV_SNAPSHOT, JSON.stringify(payload)); } catch {} }
  }
  return { ok: true, items: payload.advisories.length + payload.exploits.length + payload.news.length, sources_live: payload.sources_live, stored, store_error: storeError, brief_refreshed: briefRefreshed, ai_details_added: detailsAdded, ms: Date.now() - now , telegram };
}

// ── AI detail for action boxes ────────────────────────────────────────────────
// A short plain-English line per actionable item, generated once and carried forward
// between snapshots by item id. Output is rejected unless it is grounded in the input.
const AI_PHASE_START_LIMIT_MS = 17000;
const AI_PHASE_END_LIMIT_MS   = 21000;
const AI_DETAILS_PER_RUN      = 3;
const aiDetailsVisible = env => String(env?.AI_ACTION_DETAILS || "hidden").toLowerCase() === "visible";

function carryAiDetails(payload, prev) {
  if (!prev) return;
  const old = new Map();
  for (const a of [...(prev.advisories || []), ...(prev.exploits || []), ...(prev.news || [])]) {
    if (a.action?.ai || a.action?.ai_failed) old.set(a.id, a.action);
  }
  if (!old.size) return;
  for (const a of [...payload.advisories, ...payload.exploits, ...payload.news]) {
    const o = a.action && old.get(a.id);
    if (!o) continue;
    if (o.ai) a.action.ai = o.ai;
    else if (o.ai_failed) a.action.ai_failed = o.ai_failed;
  }
}

export function parseActionDetail(raw, item) {
  const out = String(raw || "");
  const line = k => (out.match(new RegExp(`^\\s*\\**${k}\\**\\s*[:\\-]\\s*(.+)$`, "im"))?.[1] || "").replace(/\*\*/g, "").trim();
  let inShort = line("IN SHORT"), affected = line("AFFECTED");
  if (inShort.length < 25 || inShort.length > 320) return null;
  if (/as an ai|i cannot|i can't|language model|not stated|no information/i.test(inShort)) return null;
  if (/^(not stated|unknown|n\/a|none)\b/i.test(affected) || affected.length > 160) affected = "";
  // Grounding: every CVE id and version-like number in the output must appear in the input
  const source = `${item.title} ${item.summary} ${(item.cve_ids || []).join(" ")} ${(item.also || []).map(o => o.title).join(" ")}`;
  const facts = s => [...new Set(s.match(/CVE-\d{4}-\d{4,7}|\b\d+(?:\.\d+)+[a-z0-9]*\b|\b\d{3,}\b/gi) || [])];
  for (const part of [inShort, affected]) for (const fact of facts(part)) if (!source.toLowerCase().includes(fact.toLowerCase())) return null;
  return { in_short: inShort, ...(affected ? { affected } : {}) };
}

async function generateActionDetail(env, item) {
  if (!env?.AI) return null;
  const others = (item.also || []).slice(0, 4).map(o => `- ${o.source}: ${o.title}`).join("\n");
  const prompt = `You brief busy security managers. Using ONLY the text below, explain this item in plain English.
Do not add facts, versions, CVE numbers or product names that are not in the text. Do not give generic advice.
Reply with exactly these two lines and nothing else:
IN SHORT: <one sentence, at most 35 words: what is happening and why it matters to an organisation>
AFFECTED: <products and versions exactly as named in the text, or "Not stated">

TITLE: ${item.title}
SOURCE: ${item.source}${item.cve_ids?.length ? "\nCVES: " + item.cve_ids.slice(0, 4).join(", ") : ""}
TEXT: ${String(item.summary || "").slice(0, 500)}${others ? "\nOTHER HEADLINES ON THE SAME STORY:\n" + others : ""}`;
  try {
    const model = env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast";
    const res = await env.AI.run(model, { messages: [{ role: "user", content: prompt }], max_tokens: 140, temperature: 0.1 });
    const parsed = parseActionDetail(res?.response, item);
    return parsed ? { ...parsed, model, at: Date.now() } : null;
  } catch { return null; }
}

// ── Health/status (used by the scheduled GitHub health check) ─────────────────
async function handleStatus(env) {
  const now = Date.now();
  const store = kv(env);
  let snap = null, readError = null;
  if (store) { try { snap = await store.get(KV_SNAPSHOT, { type: "json" }); } catch (e) { readError = String(e?.message || e).slice(0, 120); } }
  const age = snap?.fetched_at ? Math.round((now - snap.fetched_at) / 1000) : null;
  return jsonResponse({
    storage_bound: !!store,
    snapshot_stored: !!snap?.advisories,
    snapshot_age_seconds: age,
    scheduled_refresh_healthy: age != null && age * 1000 < SNAPSHOT_MAX_AGE_MS,
    serving: age != null && age * 1000 < SNAPSHOT_MAX_AGE_MS ? "stored snapshot" : "live build (fallback)",
    refresh_ms: snap?.refresh_ms ?? null,
    items: snap ? (snap.advisories?.length || 0) + (snap.exploits?.length || 0) + (snap.news?.length || 0) : null,
    sources_live: snap?.sources_live ?? null, sources_total: SOURCES.length,
    brief_age_seconds: snap?.brief?.generated_at ? Math.round((now - snap.brief.generated_at) / 1000) : null,
    intel: snap ? intelStats(snap) : null,
    telegram: { configured: telegramConfigured(env), channel: channelUrl(env), ...(telegramConfigured(env) ? await telegramStatus(store) : {}), live_check: await checkTelegram(env).catch(() => null) },
    read_error: readError, checked_at: new Date(now).toISOString(),
  });
}

async function recordHistory(store, d, now) {
  const hist = (await store.get(KV_HISTORY, { type: "json" })) || { days: {} };
  const all  = [...(d.advisories || []), ...(d.exploits || [])];
  hist.days[new Date(now).toISOString().slice(0, 10)] = {
    advisories: d.advisories?.length || 0,
    exploits:   d.exploits?.length || 0,
    news:       d.news?.length || 0,
    critical:   all.filter(a => a.severity === "CRITICAL").length,
    exploited:  all.filter(a => a.exploit_in_wild).length,
    breaking:   d.breaking?.length || 0,
    sources_live: d.sources_live, sources_total: d.sources_total,
    updated_at: now,
  };
  const keep = Object.keys(hist.days).sort().slice(-HISTORY_DAYS);
  hist.days = Object.fromEntries(keep.map(k => [k, hist.days[k]]));
  hist.updated_at = now;
  await store.put(KV_HISTORY, JSON.stringify(hist));
}

function intelStats(d) {
  const all = [...(d.advisories || []), ...(d.exploits || []), ...(d.news || [])];
  const bands = {};
  for (const a of all) if (a.priority) bands[a.priority.label] = (bands[a.priority.label] || 0) + 1;
  return {
    scored: all.filter(a => a.priority).length, bands,
    exploited_in_wild: all.filter(a => a.exploit_in_wild).length,
    public_exploit: all.filter(a => a.exploit_public && !a.exploit_in_wild).length,
    action_boxes: all.filter(a => a.action).length,
    ai_details: all.filter(a => a.action?.ai).length,
    ai_details_visible: !!d.ai_details_visible,
    merged_stories: (d.news || []).filter(a => (a.sources_count || 1) > 1).length,
    news_cards: (d.news || []).length,
  };
}

async function handleHistory(env) {
  const store = kv(env);
  if (!store) return jsonResponse({ days: {}, available: false });
  try {
    const hist = await store.get(KV_HISTORY, { type: "json", cacheTtl: 300 });
    return jsonResponse({ days: hist?.days || {}, updated_at: hist?.updated_at || null, available: true });
  } catch { return jsonResponse({ days: {}, available: false }); }
}

// ── Snapshot builder (shared by the cron and the live fallback) ───────────────
async function buildSnapshot(env, { now, bust, persist }) {
    // Isolates don't share memory, so per-source results live in KV / the edge cache
    await loadSharedSources(env);

    // Pick which sources to actually fetch this invocation (subrequest budget),
    // serving everything else from the per-source cache.
    const stale = SOURCES.filter(src => {
      const row = CACHE.sources[src.key];
      if (!row || bust) return true;
      return (now - row.ts) >= sourceRefreshMs(src);
    }).sort((a, b) => {
      const missA = CACHE.sources[a.key] ? 0 : 500; // never-fetched sources always go first
      const missB = CACHE.sources[b.key] ? 0 : 500;
      const diff = (sourcePriority(b) + missB) - (sourcePriority(a) + missA);
      if (diff) return diff;
      return (CACHE.sources[a.key]?.ts || 0) - (CACHE.sources[b.key]?.ts || 0); // oldest first
    });
    const fetchSet = new Set(stale.slice(0, FETCH_SLOTS).map(s => s.key));

    // Run the selected slice in parallel, each individually timed and fault-isolated
    const runs = await Promise.all(SOURCES.map(async (src) => {
      if (!fetchSet.has(src.key)) {
        const row = CACHE.sources[src.key];
        if (row) return { src, items: row.items, health: { ...row.health, cached: true } };
        return { src, items: [], health: { key: src.key, name: src.name, flag: src.flag, cat: src.cat, ok: false, items: 0, ms: 0, error: "warming up" } };
      }
      const t0 = Date.now();
      try {
        const items = (await withDeadline(Promise.resolve().then(() => src.fn()), SOURCE_DEADLINE_MS)) || [];
        // Keyword-filtered mainstream feeds are "live" even when 0 items match this cycle
        const ok = items.length > 0 || !!src.filtered;
        const health = { key: src.key, name: src.name, flag: src.flag, cat: src.cat, ok, items: items.length, ms: Date.now() - t0 };
        CACHE.sources[src.key] = { ts: now, items, health };
        return { src, items, health };
      } catch (e) {
        const health = { key: src.key, name: src.name, flag: src.flag, cat: src.cat, ok: false, items: 0, ms: Date.now() - t0, error: String(e?.message || e).slice(0, 80) };
        const prev = CACHE.sources[src.key];
        // Keep serving the last good copy if a refresh fails (stale-while-error per source)
        if (prev?.items?.length) {
          const staleHealth = { ...prev.health, stale: true, error: health.error };
          CACHE.sources[src.key] = { ts: now, items: prev.items, health: staleHealth };
          return { src, items: prev.items, health: staleHealth };
        }
        CACHE.sources[src.key] = { ts: now, items: [], health };
        return { src, items: [], health };
      }
    }));

    await saveSharedSources(env, persist);

    const byCat = { advisory: [], exploit: [], news: [], social: [] };
    // Shallow copies: enrichment below must never leak into the per-source cache
    runs.forEach(({ src, items }) => byCat[src.cat].push(...items.map(a => ({ ...a }))));
    // Social hygiene: drop job ads/promos, require security relevance in the post body
    // for hashtag streams (hashtag abusers), and strip Reddit's RSS boilerplate.
    byCat.social = byCat.social
      .filter(a => !SOCIAL_SPAM_RE.test(a.title + " " + (a.summary || "")))
      .filter(a => a.source !== "Mastodon #cybersecurity" || isSecurityText(a.title.replace(/#\w+/g, "")))
      .map(a => {
        let s = (a.summary || "").replace(/submitted by\s+\/u\/\S+/gi, "").replace(/\[link\]|\[comments\]/gi, "").replace(/\s{2,}/g, " ").trim();
        if (s.length < 20) s = a.title;
        return { ...a, summary: s };
      });

    const sortAndDedup = arr => {
      arr.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      return dedup(arr);
    };

    // Intelligence layer, step 1: evidence-based exploitation flags, then merge the same
    // story reported by several outlets into one card (see intel-core.js).
    const kevCves = new Set(byCat.advisory.filter(a => a.source === "CISA KEV").flatMap(a => a.cve_ids || []));
    const stories = prepareStories({
      advisories: sortAndDedup(byCat.advisory), exploits: sortAndDedup(byCat.exploit),
      news: sortAndDedup(byCat.news), kevCves,
    });
    const advisories = stories.advisories.slice(0, 80);
    const exploits   = stories.exploits.slice(0, 40);
    const news       = stories.news.slice(0, 110);
    const social     = sortAndDedup(byCat.social).slice(0, 60);

    // Enrich all CVE-bearing items with FIRST.org EPSS (Exploit Prediction Scoring System)
    await enrichWithEPSS([...advisories, ...exploits, ...news, ...social]);

    // Step 2: priority score (0-100, with reasons) + action guidance for what needs action
    scoreAndAdvise({ advisories, exploits, news, now });

    const payload = {
      advisories, exploits, news, social,
      breaking:      detectBreaking([...advisories, ...exploits, ...news], now),
      heatmap:       buildHeatmap([...byCat.advisory, ...byCat.exploit, ...byCat.news]),
      source_health: runs.map(r => r.health),
      sources_live:  runs.filter(r => r.health.ok).length,
      sources_total: SOURCES.length,
      fetched_at:       now,
      fetched_at_human: new Date().toUTCString(),
      from_cache:       false,
    };

    // Stale-while-error: callers refuse to replace a good snapshot with a collapsed one
    const totalItems = advisories.length + exploits.length + news.length;
    return { payload, healthy: totalItems >= 10 };
}

// ── RSS 2.0 feed (/feed.xml) — subscribe without login, email, or tracking ────
const xmlEsc = s => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export async function handleRssRequest(request, env) {
  // Warm the feed cache if this is the first request on a cold isolate
  await loadSharedFeed(env);
  if (!CACHE.feed) {
    const u = new URL(request.url);
    try { await handleFeedRequest(new Request(`${u.origin}/api/proxy?action=feed`), env); } catch {}
  }
  const d = CACHE.feed?.data;
  if (!d) return new Response("Feed warming up — retry in a few seconds.", { status: 503, headers: { "Retry-After": "10" } });

  const items = [...(d.advisories || []), ...(d.exploits || []), ...(d.news || [])]
    .filter(a => a.ts)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 60);

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
<channel>
<title>BCyberAware — Live Threat Intelligence</title>
<link>https://advisory.bcyberaware.co.in/</link>
<atom:link href="https://advisory.bcyberaware.co.in/feed.xml" rel="self" type="application/rss+xml"/>
<description>Live advisories, exploits and breach news aggregated from ${d.sources_total || "45+"} public sources by BCyberAware. No login needed.</description>
<language>en</language>
<lastBuildDate>${new Date(CACHE.feed.ts).toUTCString()}</lastBuildDate>
<ttl>30</ttl>
${items.map(a => `<item>
<title>${xmlEsc(`[${a.severity || "INFO"}] ${a.title}`)}</title>
<link>${xmlEsc(a.source_url || "https://advisory.bcyberaware.co.in/")}</link>
<guid isPermaLink="false">${xmlEsc(a.id)}</guid>
<pubDate>${new Date(a.ts).toUTCString()}</pubDate>
<category>${xmlEsc(a.category || "news")}</category>
<description>${xmlEsc(`${a.summary || a.title}${a.cve_ids?.length ? " — " + a.cve_ids.join(", ") : ""}${a.epss != null ? ` — EPSS ${a.epss}%` : ""} (Source: ${a.source})`)}</description>
</item>`).join("\n")}
</channel>
</rss>`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/rss+xml; charset=utf-8",
      "Cache-Control": "public, max-age=600",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

// ── AI Situation Summary (Workers AI) ─────────────────────────────────────────
// Normally generated by the scheduled refresh (at most every 30 min) and stored with
// the snapshot; generated on demand only when no scheduled brief exists.
async function generateBrief(env, d) {
  if (!env?.AI) return null;
  const prompt = `You are a senior cyber threat intelligence analyst writing the opening "Situation Summary" for a CISO dashboard.
Using ONLY the live feed snapshot below, write 3–4 tight sentences (max 110 words) covering: (1) the most important actively-exploited or critical vulnerabilities to patch now (name products and CVEs from the data), (2) the most significant breach/incident headlines, (3) one line on the overall risk posture. Plain prose, no bullet points, no headers, no preamble, no markdown. Do not invent CVEs or facts not in the data.

${getFeedContext(4500)}`;
  try {
    const model = env.AI_MODEL || "@cf/meta/llama-3.1-8b-instruct-fast";
    const res = await env.AI.run(model, {
      messages: [{ role: "user", content: prompt }], max_tokens: 260, temperature: 0.2,
    });
    const brief = String(res?.response || "").replace(/\s+/g, " ").trim();
    if (!brief) return null;
    return { brief, generated_at: Date.now(), generated_at_human: new Date().toUTCString(), sources: d.sources_live, items: (d.advisories?.length || 0) + (d.exploits?.length || 0) + (d.news?.length || 0), model };
  } catch { return null; }
}

async function handleBrief(env) {
  const feed = CACHE.feed;
  if (!feed) return jsonResponse({ brief: null, pending: true, reason: "feed not loaded yet" });
  if (feed.data.brief?.brief) return jsonResponse({ ...feed.data.brief, from_cache: true });
  if (CACHE.brief && (CACHE.brief.feedTs === feed.ts || (Date.now() - CACHE.brief.data.generated_at) < BRIEF_TTL_MS))
    return jsonResponse({ ...CACHE.brief.data, from_cache: true });
  if (!env?.AI) return jsonResponse({ brief: null, pending: false, reason: "AI binding not available" });

  const data = await generateBrief(env, feed.data);
  if (data) {
    CACHE.brief = { feedTs: feed.ts, data };
    return jsonResponse({ ...data, from_cache: false });
  }
  if (CACHE.brief) return jsonResponse({ ...CACHE.brief.data, from_cache: true, stale: true });
  return jsonResponse({ brief: null, pending: false, reason: "AI summary unavailable" });
}

// ── Breaking-incident detector ────────────────────────────────────────────────
// Incident-grade language + recency → powers the live ticker
const BREAKING_RE = /\b(breach(ed)?|hacked|hack of|ransomware|zero[- ]day|0[- ]day|actively exploited|exploited in the wild|data leak|leaked|stolen|exfiltrat|compromis|defaced|extortion|takedown|supply[- ]chain attack|wiper|ddos attack|credentials? (dump|theft)|millions? of (records|users|accounts)|under attack|emergency (patch|directive))\b/i;

function detectBreaking(items, now) {
  const maxAge = 48 * 60 * 60 * 1000;
  return items
    .filter(a => a.ts && (now - a.ts) < maxAge && BREAKING_RE.test(a.title + " " + (a.summary || "")))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 14)
    .map(a => ({ id: a.id, title: a.title, source: a.source, source_flag: a.source_flag, source_url: a.source_url, severity: a.severity, ts: a.ts }));
}

// ── 1. CISA KEV (JSON) ────────────────────────────────────────────────────────
async function fetchCISAKEV() {
  const r    = await fetchWithTimeout("https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json");
  const data = await r.json();
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  return data.vulnerabilities
    .filter(v => new Date(v.dateAdded) >= cutoff)
    .sort((a, b) => new Date(b.dateAdded) - new Date(a.dateAdded))
    .slice(0, 30)
    .map(v => ({
      id: "CISA-KEV-" + v.cveID, title: v.vulnerabilityName,
      severity: "CRITICAL", category: "advisory",
      date: fmtDate(v.dateAdded), ts: new Date(v.dateAdded).getTime(),
      source: "CISA KEV",
      source_url: "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
      source_color: "#e05000", source_flag: "🇺🇸",
      cve_ids: [v.cveID],
      affected_products: [v.vendorProject + " " + v.product],
      summary: v.shortDescription + " Required action: " + v.requiredAction,
      threat_actor: (v.knownRansomwareCampaignUse && v.knownRansomwareCampaignUse !== "Unknown") ? "Ransomware: " + v.knownRansomwareCampaignUse : null,
      kev_due: v.dueDate ? fmtDate(v.dueDate) : null,
      countries: ["US", "GB", "DE", "AU", "CA"],
      middle_east_relevance: getMERelevance([v.vendorProject, v.product], v.vulnerabilityName, v.shortDescription),
      patch_available: true, exploit_in_wild: true,
    }));
}

// ── 2. CISA Alerts (RSS) ──────────────────────────────────────────────────────
async function fetchCISAAlerts() {
  return rss("https://www.cisa.gov/uscert/ncas/alerts.xml", { id_prefix: "CISA-ALERT", source: "CISA Alerts", source_url: "https://www.cisa.gov/news-events/cybersecurity-advisories", source_color: "#e05000", source_flag: "🇺🇸", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 15, countries: ["US"] });
}

// ── 3. NVD (JSON) ─────────────────────────────────────────────────────────────
async function fetchNVDCritical() {
  const end   = new Date().toISOString().replace(/\.\d{3}Z$/, ".000");
  const start = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, ".000");
  const r     = await fetchWithTimeout(`https://services.nvd.nist.gov/rest/json/cves/2.0?pubStartDate=${start}&pubEndDate=${end}&cvssV3Severity=CRITICAL&resultsPerPage=20`);
  const data  = await r.json();
  return (data.vulnerabilities || []).flatMap(item => {
    const cve = item.cve;
    const desc = (cve.descriptions || []).find(d => d.lang === "en")?.value || "";
    if (!desc || desc.includes("** RESERVED **")) return [];
    const sev = cve.metrics?.cvssMetricV31?.[0]?.cvssData?.baseSeverity || cve.metrics?.cvssMetricV30?.[0]?.cvssData?.baseSeverity || "CRITICAL";
    const cvss = cve.metrics?.cvssMetricV31?.[0]?.cvssData?.baseScore || cve.metrics?.cvssMetricV30?.[0]?.cvssData?.baseScore || 9.8;
    const products = [...new Set((cve.configurations || []).flatMap(c => (c.nodes || []).flatMap(n => (n.cpeMatch || []).map(cpe => { const p = (cpe.criteria || "").split(":"); const v = (p[3] || "").replace(/_/g, " "); const pr = (p[4] || "").replace(/_/g, " "); return v && v !== "*" && pr && pr !== "*" ? `${v} ${pr}` : null }).filter(Boolean))))].slice(0, 4);
    return [{ id: "NVD-" + cve.id, title: desc.length > 100 ? desc.slice(0, 97) + "…" : desc, severity: sev, cvss, category: "advisory", date: fmtDate(cve.published), ts: new Date(cve.published).getTime(), source: "NVD / CVE.org", source_url: `https://nvd.nist.gov/vuln/detail/${cve.id}`, source_color: "#8b0000", source_flag: "🌐", cve_ids: [cve.id], affected_products: products.length ? products : ["Multiple Products"], summary: desc, threat_actor: null, countries: ["US", "GB", "DE", "CN", "RU"], middle_east_relevance: getMERelevance(products, desc, ""), patch_available: (cve.references || []).length > 0, exploit_in_wild: false }];
  });
}

// ── 4. GitHub Security Advisories (GHSA — reviewed critical/high CVEs) ────────
// The REST API rate-limits unauthenticated calls per IP (60/h). Cloudflare egress
// IPs are shared, so production often gets HTTP 403 — fall back to the public
// Atom feed, which is not rate-limited the same way.
async function fetchGitHubAdvisories() {
  try {
    return await fetchGitHubAdvisoriesAPI();
  } catch {
    const items = await rss("https://github.com/security-advisories.atom", {
      id_prefix: "GHSA",
      source: "GitHub Advisory (GHSA)",
      source_url: "https://github.com/advisories",
      source_color: "#8b5cf6",
      source_flag: "🐙",
      category: "advisory",
      default_sev: "HIGH",
      patch_avail: true,
      limit: 20,
      countries: ["US", "GB", "DE", "IN"],
    });
    return items;
  }
}

async function fetchGitHubAdvisoriesAPI() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort("timeout"), FETCH_TIMEOUT_MS);
  try {
    const r = await fetch("https://api.github.com/advisories?per_page=20&severity=critical", {
      headers: { ...UA, "Accept": "application/vnd.github+json" },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    return (Array.isArray(data) ? data : []).flatMap(a => {
      if (a.withdrawn_at) return [];
      const title = (a.summary || "").trim();
      if (!title) return [];
      const desc = decodeEntities(String(a.description || title).replace(/<[^>]+>/g, " ").replace(/[#*`>_~]/g, "").replace(/\s{2,}/g, " ").trim());
      const cves = [a.cve_id, ...(a.identifiers || []).filter(i => i.type === "CVE").map(i => i.value)].filter(Boolean);
      const uniqCves = [...new Set(cves)].slice(0, 4);
      const pkgs = [...new Set((a.vulnerabilities || []).map(v => v.package?.name ? `${v.package.ecosystem || ""} ${v.package.name}`.trim() : null).filter(Boolean))].slice(0, 4);
      const patched = (a.vulnerabilities || []).some(v => v.first_patched_version);
      const ts = new Date(a.published_at || Date.now()).getTime();
      const cvss = a.cvss?.score || 9.0;
      return [{
        id: "GHSA-" + a.ghsa_id,
        title: title.length > 125 ? title.slice(0, 122) + "…" : title,
        severity: (a.severity || "CRITICAL").toUpperCase(),
        cvss,
        category: "advisory",
        date: fmtDate(new Date(ts).toISOString()),
        ts,
        source: "GitHub Advisory (GHSA)",
        source_url: a.html_url || `https://github.com/advisories/${a.ghsa_id}`,
        source_color: "#8b5cf6",
        source_flag: "🐙",
        cve_ids: uniqCves,
        affected_products: pkgs.length ? pkgs : ["Open Source / Enterprise Package"],
        summary: desc.length > 320 ? desc.slice(0, 317) + "…" : desc,
        threat_actor: null,
        countries: ["US", "GB", "DE", "IN"],
        middle_east_relevance: getMERelevance(pkgs, title, desc),
        patch_available: patched,
        exploit_in_wild: /exploit in the wild|actively exploited|ransomware/i.test(desc),
      }];
    });
  } finally {
    clearTimeout(t);
  }
}

// ── 5. CERT-In (India) — official RSS with syndication fallback when WAF-blocked
async function fetchCERTIn() {
  try {
    const direct = await rss("https://www.cert-in.org.in/RSS/CertIn_Security_Advisories.xml", { id_prefix: "CERTIN", source: "CERT-In (India)", source_url: "https://www.cert-in.org.in", source_color: "#ff6b00", source_flag: "🇮🇳", category: "advisory", default_sev: "HIGH", patch_avail: true, limit: 15, countries: ["IN"] });
    if (direct && direct.length > 0) return direct;
  } catch {}
  const items = await rss("https://news.google.com/rss/search?q=%22CERT-In%22+advisory+OR+vulnerability+OR+warning+OR+alert&hl=en-IN&gl=IN&ceid=IN:en", {
    id_prefix: "CERTIN",
    source: "CERT-In (India)",
    source_url: "https://www.cert-in.org.in",
    source_color: "#ff6b00",
    source_flag: "🇮🇳",
    category: "advisory",
    default_sev: "HIGH",
    patch_avail: true,
    limit: 12,
    countries: ["IN", "AE"],
  });
  return items.filter(a => /cert-in|indian computer emergency/i.test(a.title + " " + a.summary));
}

// ── FIRST.org EPSS batch enrichment (30-day exploitation probability) ─────────
async function enrichWithEPSS(items) {
  try {
    const cves = [...new Set(items.flatMap(a => a.cve_ids || []).filter(c => /^CVE-\d{4}-\d{4,7}$/.test(c)))].slice(0, 90);
    if (!cves.length) return;
    const r = await fetchWithTimeout(`https://api.first.org/data/v1/epss?cve=${cves.join(",")}`, 5500);
    if (!r.ok) return;
    const data = await r.json();
    const map = {};
    (data.data || []).forEach(row => {
      if (row.cve && row.epss != null) {
        map[row.cve] = {
          epss: Math.round(parseFloat(row.epss) * 1000) / 10, // percentage 0.0 - 100.0
          percentile: Math.round(parseFloat(row.percentile || 0) * 100),
        };
      }
    });
    items.forEach(item => {
      if (!item.cve_ids?.length) return;
      let best = null;
      for (const c of item.cve_ids) {
        if (map[c] && (!best || map[c].epss > best.epss)) best = { cve: c, ...map[c] };
      }
      if (best) {
        item.epss = best.epss;
        item.epss_percentile = best.percentile;
      }
    });
  } catch {}
}

// ── Telegram (HTML scrape) ────────────────────────────────────────────────────
async function fetchTelegramDarkFeed() {
  const r = await fetchWithTimeout("https://t.me/s/secharvester", 14000);
  const html = await r.text();
  const msgs  = [...html.matchAll(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].slice(0, 8);
  const dates = [...html.matchAll(/datetime="([^"]+)"/g)].slice(0, 8);
  const links = [...html.matchAll(/href="(https:\/\/t\.me\/[^"]+)"/g)].slice(0, 8);
  return msgs.flatMap((m, i) => {
    const text = m[1].replace(/<[^>]+>/g, "").trim();
    if (!text || text.length < 20) return [];
    const ts = dates[i] ? new Date(dates[i][1]).getTime() : Date.now();
    return [{ id: `TG-${i}-${ts}`, title: text.slice(0, 100), severity: "HIGH", category: "news", date: fmtDate(new Date(ts).toISOString()), ts, source: "Telegram: DarkFeed", source_url: links[i] ? links[i][1] : "https://t.me/secharvester", source_color: "#0088cc", source_flag: "📡", cve_ids: [], affected_products: [], summary: text.slice(0, 300), threat_actor: null, countries: ["RU", "CN", "IR", "KP", "US"], middle_east_relevance: "MEDIUM", patch_available: false, exploit_in_wild: false }];
  });
}

// ── India mainstream (keyword-filtered) ───────────────────────────────────────
const CYBER_KW = ["cyber", "hack", "breach", "malware", "ransomware", "phishing", "vulnerability", "data leak", "attack", "security", "fraud", "scam", "cert-in", "rbi", "digital arrest", "upi", "banking", "privacy", "dpdp", "meity", "deepfake"];

async function fetchTheHindu() {
  const all = await rss("https://www.thehindu.com/sci-tech/technology/feeder/default.rss", { id_prefix: "HINDU", source: "The Hindu Tech", source_url: "https://www.thehindu.com/sci-tech/technology/", source_color: "#b71c1c", source_flag: "🇮🇳", category: "news", default_sev: "MEDIUM", limit: 30, countries: ["IN"] });
  return all.filter(a => CYBER_KW.some(k => (a.title + " " + a.summary).toLowerCase().includes(k)));
}

async function fetchEconomicTimes() {
  const all = await rss("https://economictimes.indiatimes.com/rssfeedstopstories.cms", { id_prefix: "ET", source: "Economic Times IT", source_url: "https://economictimes.indiatimes.com/tech", source_color: "#e65100", source_flag: "🇮🇳", category: "news", default_sev: "MEDIUM", limit: 30, countries: ["IN"] });
  return all.filter(a => CYBER_KW.some(k => (a.title + " " + a.summary).toLowerCase().includes(k)));
}

async function fetchArsTechnica() {
  const all = await rss("https://feeds.arstechnica.com/arstechnica/index", { id_prefix: "ARS", source: "Ars Technica", source_url: "https://arstechnica.com/security/", source_color: "#ff6600", source_flag: "📰", category: "news", default_sev: "MEDIUM", limit: 25, countries: ["US"] });
  const kw = ["security", "hack", "breach", "malware", "ransomware", "vulnerability", "cve", "exploit", "phishing", "cyber", "apt", "zero-day", "zero day"];
  return all.filter(a => kw.some(k => (a.title + " " + a.summary).toLowerCase().includes(k)));
}

// ── Social / community sources ────────────────────────────────────────────────
// Word-boundary regex (plain substring matching let "https" match "ttp", "social" match "soc", etc.)
const SOCIAL_RE = /\b(cve-\d{4}-\d+|cyber\w*|hack(ed|er|ers|ing)?|breach(ed|es)?|malware|ransomware|ransom|phishing|vulnerab\w*|vuln|exploit\w*|threat\w*|apt\d*|zero[- ]day|0[- ]?day|patch(ed|es|ing)?|infosec|soc|siem|edr|xdr|pentest\w*|red[- ]team\w*|blue[- ]team\w*|incident|botnet|c2|ioc|iocs|ttps?|mitre|att&ck|nist|owasp|data leak|leak(ed|s)?|backdoor\w*|rce|xss|sqli|sql injection|auth(entication)? bypass|credential\w*|mfa|zero trust|dfir|forensic\w*|cisa|cert-in|ncsc|dark ?web|spyware|stalkerware|trojan|rootkit|cryptojack\w*|ddos|deepfake\w*|scam\w*|fraud\w*|security|attack(er|ers|s)?|compromis\w*|intrusion|exfiltrat\w*|encrypt\w*|privacy|gdpr|dpdp|firewall|vpn|identity theft)\b/i;
const isSecurityText = t => SOCIAL_RE.test(t);
const SOCIAL_SPAM_RE = /apply (here|now)|we'?re hiring|hiring\b|job (opening|alert|post)|\bjobs?\b.*\b(remote|senior|engineer|analyst)\b|jobicy|careers?\b|\bsalary\b|giveaway|discount code|coupon|% off|buy now|free trial|webinar|register (now|today)|sign up (now|today)|subscribe to|our course|enroll|bootcamp|certification (course|training)/i;
const stripHtml = s => decodeEntities(String(s || "").replace(/<br\s*\/?>/gi, " ").replace(/<\/p>/gi, " ").replace(/<[^>]+>/g, "")).replace(/\s{2,}/g, " ").trim();

function socialItem({ id, text, url, author, ts, source, source_color, source_flag, countries }) {
  const title = text.length > 120 ? text.slice(0, 117) + "…" : text;
  const cves = [...new Set(text.match(/CVE-\d{4}-\d{4,7}/g) || [])].slice(0, 4);
  return { id, title, severity: "LOW", category: "social", date: fmtDate(new Date(ts).toISOString()), ts, source, source_url: url, source_color, source_flag, author, cve_ids: cves, affected_products: [], summary: text.length > 400 ? text.slice(0, 397) + "…" : text, threat_actor: null, countries: countries || ["US"], middle_east_relevance: getMERelevance([], text, ""), patch_available: false, exploit_in_wild: /exploit|ransomware|in the wild/i.test(text) };
}

// infosec.exchange — the infosec community's Mastodon home (public local timeline, no auth)
async function fetchInfosecExchange() {
  const r = await fetchWithTimeout("https://infosec.exchange/api/v1/timelines/public?local=true&limit=40");
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const posts = await r.json();
  return posts
    .filter(p => !p.in_reply_to_id && p.visibility === "public" && !p.sensitive)
    .map(p => ({ p, text: stripHtml(p.content) }))
    .filter(({ text }) => text.length >= 40 && isSecurityText(text))
    .slice(0, 15)
    .map(({ p, text }) => socialItem({ id: "IEX-" + p.id, text, url: p.url, author: "@" + p.account.acct, ts: new Date(p.created_at).getTime(), source: "infosec.exchange", source_color: "#6364ff", source_flag: "🐘", countries: ["US", "GB", "DE"] }));
}

// Bluesky — public AppView API (getAuthorFeed across verified security feeds, no auth required)
async function fetchBluesky() {
  const actors = [
    "bleepingcomputer.com",
    "malwrhunterteam.bsky.social",
    "troyhunt.com",
    "schneier.com",
    "infosec.skyfleet.blue",
  ];
  // Rotate 3 of 5 actors per cycle to conserve the Worker subrequest budget
  const start = Math.floor(Date.now() / 600000) % actors.length;
  const pick = [0, 1, 2].map(i => actors[(start + i) % actors.length]);
  const settled = await Promise.allSettled(
    pick.map(actor =>
      fetchWithTimeout(`https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(actor)}&limit=5&filter=posts_no_replies`, 6500)
        .then(r => (r.ok ? r.json() : { feed: [] }))
    )
  );
  const posts = settled.flatMap(s => (s.status === "fulfilled" ? (s.value.feed || []).map(f => f.post).filter(Boolean) : []));
  if (!posts.length) throw new Error("No Bluesky posts fetched");
  return posts
    .filter(p => p.record?.text && p.record.text.length >= 35 && !p.record.reply && isSecurityText(p.record.text))
    .sort((a, b) => new Date(b.indexedAt || b.record?.createdAt || 0) - new Date(a.indexedAt || a.record?.createdAt || 0))
    .slice(0, 15)
    .map(p => {
      const rkey = (p.uri || "").split("/").pop();
      return socialItem({
        id: "BSKY-" + rkey,
        text: p.record.text,
        url: `https://bsky.app/profile/${p.author.handle}/post/${rkey}`,
        author: "@" + p.author.handle,
        ts: new Date(p.indexedAt || p.record.createdAt).getTime(),
        source: "Bluesky",
        source_color: "#0085ff",
        source_flag: "🦋",
        countries: ["US", "GB"],
      });
    });
}

// Hacker News — Algolia public API, security stories only
async function fetchHackerNewsYC() {
  const r = await fetchWithTimeout("https://hn.algolia.com/api/v1/search_by_date?query=security&tags=story&hitsPerPage=40");
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  return (data.hits || [])
    .filter(h => h.title && isSecurityText(h.title) && (h.points || 0) >= 3)
    .slice(0, 15)
    .map(h => ({ ...socialItem({ id: "HN-" + h.objectID, text: h.title, url: h.url || `https://news.ycombinator.com/item?id=${h.objectID}`, author: `${h.points} pts · ${h.num_comments || 0} comments`, ts: new Date(h.created_at).getTime(), source: "Hacker News", source_color: "#ff6600", source_flag: "🟠", countries: ["US"] }), summary: `${h.title} — discussion on Hacker News (${h.points} points, ${h.num_comments || 0} comments)`, source_url: `https://news.ycombinator.com/item?id=${h.objectID}` }));
}

// ── Generic RSS/Atom fetch + parse ────────────────────────────────────────────
async function rss(url, opts) {
  const r = await fetchWithTimeout(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return parseRSS(await r.text(), opts);
}

function parseRSS(xml, opts) {
  let blocks = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)];
  if (!blocks.length) blocks = [...xml.matchAll(/<item [^>]*>([\s\S]*?)<\/item>/g)];
  if (!blocks.length) blocks = [...xml.matchAll(/<entry[^>]*>([\s\S]*?)<\/entry>/g)];
  const now = Date.now();
  return blocks.slice(0, opts.limit).flatMap(([, block]) => {
    const get = tag => (block.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`))
      || block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`))
      || [])[1]?.trim() || "";
    const descRaw = get("description") || get("summary") || get("content") || "";
    // decode entities FIRST so escaped markup (&lt;br&gt;) is stripped as real tags
    const desc = decodeEntities(decodeEntities(descRaw).replace(/<[^>]+>/g, " ")).replace(/\s{2,}/g, " ").trim(); // twice: feeds often double-encode
    let title = decodeEntities(decodeEntities(get("title"))).replace(/<[^>]+>/g, "").trim();
    if (!title && desc) title = desc.length > 120 ? desc.slice(0, 117) + "…" : desc; // Mastodon RSS has no <title>
    let link = get("link")
      || block.match(/<link[^>]+href="([^"]+)"/)?.[1]
      || get("guid") || get("id") || opts.source_url;
    if (link && link.startsWith("tag:github.com") && link.includes("GHSA-")) {
      const ghsaMatch = link.match(/GHSA-[a-z0-9-]+/i);
      if (ghsaMatch) link = `https://github.com/advisories/${ghsaMatch[0]}`;
    }
    const date = get("pubDate") || get("dc:date") || get("updated") || get("published") || "";
    if (!title) return [];
    let ts = date ? parseFeedDate(date) : now;
    if (!Number.isFinite(ts) || ts > now + 60 * 60 * 1000) ts = now; // guard bad/future dates
    const cves = [...new Set((title + " " + desc).match(/CVE-\d{4}-\d{4,7}/g) || [])].slice(0, 5);
    const lower = (title + " " + desc).toLowerCase();
    const sev = lower.includes("critical") ? "CRITICAL" : lower.includes("high") ? "HIGH" : opts.default_sev;
    const hashId = Math.abs([...title].reduce((h, c) => Math.imul(31, h) + c.charCodeAt(0) | 0, 0)).toString(16).slice(0, 8).toUpperCase();
    const pm = title.match(/(?:for|in|affecting)\s+(.+?)(?:\s*$|\s*[-–(])/i);
    // Social posts: derive author from Mastodon (/@user/) or Reddit (<author><name>) markup
    const author = opts.category === "social"
      ? (link.match(/https?:\/\/[^/]+\/(@[\w.-]+)/)?.[1] || get("name").replace(/^\/?u\//, "@") || null)
      : undefined;
    return [{
      id: `${opts.id_prefix}-${hashId}`, title, severity: sev, category: opts.category,
      date: fmtDate(new Date(ts).toISOString()), ts, ...(author ? { author } : {}),
      source: opts.source, source_url: link, source_color: opts.source_color, source_flag: opts.source_flag,
      cve_ids: cves, affected_products: pm ? [pm[1].trim()] : [],
      summary: desc.length > 300 ? desc.slice(0, 297) + "…" : (desc || title),
      threat_actor: detectThreatActor(title + " " + desc), countries: opts.countries || ["US"],
      middle_east_relevance: getMERelevance(pm ? [pm[1]] : [], title, desc),
      patch_available: !!opts.patch_avail,
      exploit_in_wild: !!opts.exploit_wild || lower.includes("exploit") || lower.includes("ransomware"),
    }];
  });
}

// ── OpenCTI-style Intrusion Set / Threat Actor resolver ──────────────────────
const INTRUSION_SETS = [
  ["Lazarus Group (APT38 · DPRK)", /\blazarus\b|apt38|bluenoroff|andariel|kimsuky|north korea[n]? (hacker|threat|group|apt)/i],
  ["Fancy Bear (APT28 · Russia GRU)", /\bapt28\b|fancy bear|sofacy|forest blizzard|strontium|sednit/i],
  ["Midnight Blizzard (APT29 · Russia SVR)", /\bapt29\b|cozy bear|midnight blizzard|nobelium|yttrium|the dukes/i],
  ["Sandworm (APT44 · Russia GRU)", /\bsandworm\b|apt44|seashell blizzard|voodoo bear|iridium/i],
  ["Volt Typhoon (China PLA)", /volt typhoon|bronze silhouette|vanguard panda/i],
  ["Salt Typhoon (China MSS)", /salt typhoon|famous sparrow|ghostemperor/i],
  ["APT41 (Double Dragon · China)", /\bapt41\b|winnti|barium|wicked panda|double dragon/i],
  ["Charming Kitten (APT35 · Iran IRGC)", /\bapt35\b|charming kitten|mint sandstorm|phosphorus|educache/i],
  ["MuddyWater (Iran MOIS)", /muddywater|mango sandstorm|mercury|static kitten/i],
  ["OilRig (APT34 · Iran)", /oilrig|\bapt34\b|hazel sandstorm|helix kitten/i],
  ["Scattered Spider (UNC3944)", /scattered spider|octo tempest|unc3944|0ktapus|\blapsus\$?\b/i],
  ["LockBit Ransomware", /\blockbit\b/i],
  ["Qilin Ransomware", /\bqilin\b/i],
  ["Akira Ransomware", /\bakira\b.*ransom|ransom.*\bakira\b/i],
  ["Cl0p Ransomware (TA505)", /\bcl0p\b|\bclop\b|\bta505\b|\bfin11\b/i],
  ["BlackBasta Ransomware", /black\s*basta/i],
  ["RansomHub", /ransomhub/i],
  ["Play Ransomware", /\bplay ransomware\b/i],
  ["Medusa Ransomware", /medusa ransomware/i],
  ["FIN7 (Carbanak)", /\bfin7\b|carbanak|sangria tempest/i],
];
function detectThreatActor(text) {
  for (const [label, re] of INTRUSION_SETS) {
    if (re.test(text)) return label;
  }
  return null;
}

// JS Date can't parse European tz abbreviations (CEST/CET etc.) — map to offsets
const TZ_ABBR = { CEST: "+0200", CET: "+0100", EEST: "+0300", EET: "+0200", BST: "+0100", EDT: "-0400", EST: "-0500", CDT: "-0500", CST: "-0600", MDT: "-0600", MST: "-0700", PDT: "-0700", PST: "-0800", IST: "+0530", AEST: "+1000", AEDT: "+1100", JST: "+0900" };
function parseFeedDate(s) {
  let t = new Date(s).getTime();
  if (Number.isFinite(t)) return t;
  const fixed = s.replace(/\b([A-Z]{2,4})\b\s*$/, (m, abbr) => TZ_ABBR[abbr] || m);
  t = new Date(fixed).getTime();
  return Number.isFinite(t) ? t : NaN;
}

function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (m, n) => { const c = +n; return c > 31 && c < 1114112 ? String.fromCodePoint(c) : " "; })
    .replace(/&#x([0-9a-f]+);/gi, (m, h) => { const c = parseInt(h, 16); return c > 31 && c < 1114112 ? String.fromCodePoint(c) : " "; })
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#8217;/g, "'").replace(/&#8216;/g, "'").replace(/&#8220;|&#8221;/g, '"').replace(/&nbsp;/g, " ");
}

// ── Heatmap ───────────────────────────────────────────────────────────────────
function buildHeatmap(all) {
  const counts = {};
  const NAMES = { US: "United States", GB: "United Kingdom", CN: "China", RU: "Russia", IN: "India", DE: "Germany", AU: "Australia", CA: "Canada", FR: "France", IR: "Iran", KP: "North Korea", AE: "UAE", SA: "Saudi Arabia", QA: "Qatar", KW: "Kuwait", PK: "Pakistan", UA: "Ukraine", BR: "Brazil", JP: "Japan", KR: "South Korea", NL: "Netherlands", SG: "Singapore", TR: "Turkey", IL: "Israel", ZA: "South Africa", NG: "Nigeria", MX: "Mexico", IT: "Italy", ES: "Spain" };
  all.forEach(a => (a.countries || []).forEach(c => { counts[c] = (counts[c] || 0) + (a.severity === "CRITICAL" ? 4 : a.severity === "HIGH" ? 3 : a.severity === "MEDIUM" ? 2 : 1); }));
  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([code, score]) => ({ code, score, name: NAMES[code] || code, level: score > 20 ? "CRITICAL" : score > 12 ? "HIGH" : score > 6 ? "MEDIUM" : "LOW" }));
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function fmtDate(iso) { return new Date(iso).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }); }

function getMERelevance(products, title, desc) {
  const text = [...products, title, desc].join(" ").toLowerCase();
  const hi = ["fortinet", "palo alto", "cisco", "microsoft", "sap", "ivanti", "juniper", "f5", "checkpoint", "vmware", "citrix", "oracle", "exchange", "sharepoint", "windows server", "active directory", "vpn", "firewall", "logistics", "transport", "energy", "oil", "gas", "government", "banking", "finance", "telecom", "scada", "industrial", "ics", " ot ", "middle east", "gcc", "uae", "saudi", "dubai", "qatar", "kuwait", "bahrain", "oman", "india", "rbi", "cert-in", "nciipc", "upi", "meity"];
  return hi.some(k => text.includes(k)) ? "HIGH" : "MEDIUM";
}

// Dedup on CVE-set OR normalized title (kills cross-source duplicates of the same story)
// Exact duplicates (same CVE set or same headline). The first listed is kept and the
// other sources are remembered on it, so corroboration is not thrown away. A CISA KEV
// entry always wins the card, because it carries the authoritative exploitation status.
function dedup(arr) {
  const byKey = new Map(), out = [];
  const ref = a => ({ source: a.source, source_flag: a.source_flag, source_url: a.source_url, title: a.title });
  for (const a of arr) {
    const cveKey   = a.cve_ids?.length ? "cve:" + [...a.cve_ids].sort().join(",") : null;
    const titleKey = "t:" + a.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 70);
    const rec = (cveKey && byKey.get(cveKey)) || byKey.get(titleKey);
    if (!rec) {
      const r = { idx: out.length };
      out.push(a);
      if (cveKey) byKey.set(cveKey, r);
      byKey.set(titleKey, r);
      continue;
    }
    let lead = out[rec.idx], other = a;
    if (lead.source === other.source) continue;
    if (other.source === "CISA KEV" && lead.source !== "CISA KEV") {
      const { also, ...leadOnly } = lead;
      out[rec.idx] = { ...other, also: also || [] };
      other = leadOnly; lead = out[rec.idx];
    }
    lead.also = lead.also || [];
    if (!lead.also.some(o => o.source === other.source)) lead.also.push(ref(other));
  }
  for (const a of out) if (a.also) { if (a.also.length) a.sources_count = 1 + a.also.length; else delete a.also; }
  return out;
}
