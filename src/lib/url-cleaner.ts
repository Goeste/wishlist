/**
 * Removes tracking and bot-challenge parameters from product links
 * (utm_*, fbclid, Shopify/Cloudflare challenge tokens, Amazon ref tags, ...).
 * Parameters that select a product or variant (variant, th, psc, ...) are kept.
 * Used on the client when a link is pasted and on the server before links are stored or fetched.
 */

const EXACT_PARAMS = new Set([
    // bot challenges
    "__shopify_bv_challenge",
    "__cf_chl_tk",
    "__cf_chl_rt_tk",
    "__cf_chl_f_tk",
    "__cf_chl_captcha_tk__",
    "__cf_chl_jschl_tk__",
    // click ids / campaign trackers
    "fbclid",
    "gclid",
    "gclsrc",
    "gbraid",
    "wbraid",
    "dclid",
    "msclkid",
    "yclid",
    "twclid",
    "ttclid",
    "li_fat_id",
    "igshid",
    "srsltid",
    "mkt_tok",
    "_ga",
    "_gl",
    "cmp",
    "spm",
    "trk",
    "trkcampaign",
    // Shopify search tracking
    "_pos",
    "_sid",
    "_ss",
    "_psq"
]);

/** Amazon tracking; product and variant stay in the path and in th / psc */
const AMAZON_PARAMS = new Set([
    "ref",
    "ref_",
    "tag",
    "linkcode",
    "linkid",
    "language",
    "crid",
    "sprefix",
    "keywords",
    "qid",
    "sr",
    "dib",
    "dib_tag",
    "content-id",
    "camp",
    "creative",
    "creativeasin",
    "ascsubtag",
    "smid",
    "social_share",
    "starsleft",
    "skiptwisterog"
]);

const PARAM_PREFIXES = ["utm_", "__cf_chl", "cf_chl", "pd_rd_", "pf_rd_", "_hs", "mc_", "sc_", "itm_"];

const isTrackingParam = (name: string, amazon: boolean) => {
    const key = name.toLowerCase();
    return EXACT_PARAMS.has(key) || PARAM_PREFIXES.some((p) => key.startsWith(p)) || (amazon && AMAZON_PARAMS.has(key));
};

/** Returns the link without tracking/challenge parameters; anything that is not a valid URL is returned unchanged. */
export const cleanUrl = <T extends string | null | undefined>(raw: T): T => {
    if (!raw) return raw;
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        return raw;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return raw;

    const amazon = /(^|\.)amazon\.[a-z.]+$/i.test(url.hostname);
    for (const name of [...new Set(url.searchParams.keys())]) {
        if (isTrackingParam(name, amazon)) url.searchParams.delete(name);
    }
    // Amazon: ".../dp/B0XXXX/ref=sr_1_3" -> ".../dp/B0XXXX"
    if (amazon) {
        url.pathname = url.pathname.replace(/\/ref=[^/]*$/i, "");
    }
    return url.toString() as T;
};
