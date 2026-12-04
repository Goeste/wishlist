import { gotScraping } from "got-scraping";
import { env } from "$env/dynamic/private";
import { logger } from "$lib/server/logger";
import { isChallengePage } from "./blocked";
import { cleanUrl } from "$lib/url-cleaner";
import { getConfig } from "$lib/server/config";
import { client } from "$lib/server/prisma";

export interface HtmlResponse {
    status: number;
    url: string;
    body: string;
}

/**
 * Shops that block datacenter IPs (e.g. ikea.com, lego.com) can be fetched through a proxy
 * on a residential connection: PRICE_PROXY=http://host:port, PRICE_PROXY_HOSTS=ikea.com,lego.com
 * (a host matches itself and its subdomains). All other requests use HTTP(S)_PROXY or go direct.
 */
const priceProxyHosts = () =>
    (env.PRICE_PROXY_HOSTS ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase().replace(/^\./, ""))
        .filter(Boolean);

/**
 * Hosts that blocked the server but worked through the proxy (admin option "autoProxy").
 * Stored in system_config so they survive restarts; not part of the admin settings form.
 */
const LEARNED_HOSTS_KEY = "priceProxy.learnedHosts";
const autoProxyHosts = new Set<string>();

/** Loads the learned hosts from the database (once at server start). */
export const loadLearnedProxyHosts = async () => {
    const row = await client.systemConfig.findUnique({
        where: { key_groupId: { key: LEARNED_HOSTS_KEY, groupId: "global" } }
    });
    for (const host of (row?.value ?? "").split(",")) {
        if (host.trim()) autoProxyHosts.add(host.trim());
    }
    if (autoProxyHosts.size > 0) {
        logger.info({ hosts: [...autoProxyHosts] }, "price-proxy: loaded learned hosts");
    }
};

const saveLearnedProxyHosts = async () => {
    const value = [...autoProxyHosts].sort().join(",");
    await client.systemConfig.upsert({
        where: { key_groupId: { key: LEARNED_HOSTS_KEY, groupId: "global" } },
        create: { key: LEARNED_HOSTS_KEY, groupId: "global", value },
        update: { value }
    });
};

export const usesPriceProxy = (url: URL) => {
    if (!env.PRICE_PROXY) return false;
    const host = url.hostname.toLowerCase();
    return autoProxyHosts.has(host) || priceProxyHosts().some((h) => host === h || host.endsWith("." + h));
};

const isAutoProxyEnabled = async () => {
    if (!env.PRICE_PROXY) return false;
    try {
        return (await getConfig()).priceCompare.autoProxy === true;
    } catch {
        return false;
    }
};

export const determineProxy = (url: URL) => {
    if (usesPriceProxy(url)) return env.PRICE_PROXY;
    if (url.protocol === "http:") {
        return env.http_proxy || env.HTTP_PROXY;
    } else if (url.protocol === "https:") {
        return env.https_proxy || env.HTTPS_PROXY;
    }
};

/**
 * Hosts that keep blocking us (403/503 or a JavaScript challenge) are paused for a while
 * instead of being hammered on every run. The price data then comes from the other
 * sources (Amazon, idealo, brickmerge). A single successful request clears the counter.
 */
const BLOCK_THRESHOLD = 3; // consecutive blocked fetches before a host is paused
const BLOCK_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const blockedHosts = new Map<string, { count: number; until: number }>();

const isHostPaused = (host: string) => {
    const entry = blockedHosts.get(host);
    if (!entry || entry.until === 0) return false;
    if (Date.now() < entry.until) return true;
    blockedHosts.delete(host); // cooldown over – try again
    return false;
};

const recordBlocked = (host: string) => {
    const count = (blockedHosts.get(host)?.count ?? 0) + 1;
    const until = count >= BLOCK_THRESHOLD ? Date.now() + BLOCK_COOLDOWN_MS : 0;
    blockedHosts.set(host, { count, until });
    if (until) {
        logger.info(
            { host, hours: BLOCK_COOLDOWN_MS / 3_600_000 },
            "price-compare: host keeps blocking, pausing requests"
        );
    }
};

type Attempt = { page: HtmlResponse | null; blocked: boolean };

/** Up to `attempts` requests through `proxyUrl`; `blocked` = 403/503 or a bot-check page. */
const tryFetch = async (
    url: URL,
    proxyUrl: string | undefined,
    attempts: number,
    timeoutMs: number,
    headers?: Record<string, string>
): Promise<Attempt> => {
    let blocked = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
            const resp = await gotScraping({
                url,
                proxyUrl,
                headerGeneratorOptions: {
                    devices: ["desktop"],
                    locales: ["de-DE"]
                },
                headers,
                timeout: { request: timeoutMs },
                throwHttpErrors: false
            });

            const challenge = resp.statusCode < 300 && isChallengePage(resp.body);
            if (resp.statusCode >= 200 && resp.statusCode < 300 && !challenge) {
                return { page: { status: resp.statusCode, url: resp.url, body: resp.body }, blocked: false };
            }

            const retryable = challenge || [403, 429, 503].includes(resp.statusCode);
            blocked = challenge || [403, 503].includes(resp.statusCode);
            logger.warn(
                { url: url.toString(), status: resp.statusCode, challenge, attempt, proxy: !!proxyUrl },
                "price-compare: unexpected status" + (retryable && attempt < attempts ? ", retrying" : "")
            );
            if (!retryable) return { page: null, blocked };
        } catch (err) {
            blocked = false;
            logger.warn({ url: url.toString(), err, attempt, proxy: !!proxyUrl }, "price-compare: request failed");
        }
        if (attempt < attempts) await sleep(1_000 * attempt);
    }
    return { page: null, blocked };
};

/**
 * With the admin option "autoProxy": fetch a page that blocked the server through PRICE_PROXY.
 * If that works, the host (and its images) goes through the proxy from now on.
 */
export const fetchViaAutoProxy = async (
    url: URL,
    timeoutMs = 20_000,
    headers?: Record<string, string>
): Promise<HtmlResponse | null> => {
    if (usesPriceProxy(url) || !(await isAutoProxyEnabled())) return null;
    const result = await tryFetch(url, env.PRICE_PROXY, 2, timeoutMs, headers);
    if (!result.page) return null;
    const host = url.hostname.toLowerCase();
    autoProxyHosts.add(host);
    logger.info({ host }, "price-proxy: host blocks the server, using the proxy from now on");
    await saveLearnedProxyHosts().catch((err) => logger.warn({ err }, "price-proxy: saving learned hosts failed"));
    return result.page;
};

/**
 * Fetches a page with browser-like headers and TLS fingerprint (got-scraping).
 * Plain `fetch` gets blocked with 403 by lego.com and idealo.de.
 * Bot protection (e.g. lego.com) sporadically answers 403 depending on the randomly
 * generated header fingerprint, so blocked requests are retried with a fresh one.
 * Still blocked: retried through PRICE_PROXY if the admin enabled "autoProxy".
 * Hosts that stay blocked are paused (see BLOCK_COOLDOWN_MS).
 * Returns null on network errors, non-2xx responses and for paused hosts.
 */
export const fetchHtml = async (
    rawUrl: string,
    timeoutMs = 20_000,
    attempts = 3,
    headers?: Record<string, string>
): Promise<HtmlResponse | null> => {
    let url: URL;
    try {
        url = new URL(cleanUrl(rawUrl));
    } catch {
        return null;
    }

    const host = url.hostname;
    if (isHostPaused(host)) return null;

    const direct = await tryFetch(url, determineProxy(url), attempts, timeoutMs, headers);
    if (direct.page) {
        blockedHosts.delete(host);
        return direct.page;
    }
    if (!direct.blocked) return null;

    const viaProxy = await fetchViaAutoProxy(url, timeoutMs, headers);
    if (viaProxy) {
        blockedHosts.delete(host);
        return viaProxy;
    }

    recordBlocked(host);
    return null;
};

/**
 * Downloads a file (e.g. a product image) from a shop behind PRICE_PROXY.
 * Returns null on errors and non-2xx responses.
 */
export const fetchBinaryViaPriceProxy = async (rawUrl: string, timeoutMs = 20_000): Promise<Buffer | null> => {
    try {
        const url = new URL(rawUrl);
        const resp = await gotScraping({
            url,
            proxyUrl: determineProxy(url),
            headerGeneratorOptions: { devices: ["desktop"], locales: ["de-DE"] },
            // no AVIF: sharp in the image cannot decode it
            headers: { accept: "image/webp,image/jpeg,image/png;q=0.9,*/*;q=0.5" },
            responseType: "buffer",
            timeout: { request: timeoutMs },
            throwHttpErrors: false
        });
        if (resp.statusCode >= 200 && resp.statusCode < 300) return resp.body as Buffer;
        logger.warn({ url: rawUrl, status: resp.statusCode }, "price-proxy: download failed");
    } catch (err) {
        logger.warn({ url: rawUrl, err }, "price-proxy: download failed");
    }
    return null;
};

/** Minimal HTML entity decoding for attribute values. */
export const decodeEntities = (str: string) =>
    str
        .replace(/&#0*34;/g, '"')
        .replace(/&#0*39;/g, "'")
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&");

/** Returns all parsed JSON-LD blocks of a page (flattening arrays and @graph). */
export const extractJsonLd = (html: string): Record<string, any>[] => {
    const blocks: Record<string, any>[] = [];
    const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
        try {
            const parsed = JSON.parse(match[1].trim());
            const list = Array.isArray(parsed) ? parsed : [parsed];
            for (const entry of list) {
                if (entry && Array.isArray(entry["@graph"])) blocks.push(...entry["@graph"]);
                else if (entry) blocks.push(entry);
            }
        } catch {
            // ignore malformed blocks
        }
    }
    return blocks;
};

export const findJsonLdOfType = (html: string, type: string) =>
    extractJsonLd(html).find((b) => b["@type"] === type || (Array.isArray(b["@type"]) && b["@type"].includes(type)));

/** Parses "1.234,56 €" / "395,00" / "1,234.56" into a number. */
export const parsePrice = (raw: string | number | null | undefined): number | null => {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    let s = raw.replace(/[^\d.,]/g, "");
    if (!s) return null;
    if (/,\d{1,2}$/.test(s)) {
        s = s.replace(/\./g, "").replace(",", ".");
    } else {
        s = s.replace(/,/g, "");
    }
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
