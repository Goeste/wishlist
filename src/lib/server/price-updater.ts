import { client } from "./prisma";
import { logger } from "./logger";
import metascraper from "metascraper";
import metascraperShopping from "./shopping";
import { fetchHtml, usesPriceProxy } from "./price-compare/http";
import { fetchShopifyProduct } from "./price-compare/shopify";
import { cleanUrl } from "$lib/url-cleaner";
import { fetchAmazonOffer, isAmazonUrl } from "./price-compare/amazon";

const scraper = metascraper([metascraperShopping()]);

interface FetchedPrice {
    value: number;
    currency: string;
}

/**
 * Fetches the current price for a URL using the existing metascraper shopping module.
 * Returns null if price or currency could not be determined.
 */
async function fetchPriceForUrl(rawUrl: string): Promise<FetchedPrice | null> {
    const url = cleanUrl(rawUrl);
    // amazon: current price (incl. deals) from the offers panel, the product page often has no buy box
    if (isAmazonUrl(url)) {
        const offer = await fetchAmazonOffer(url);
        if (offer?.price) return offer.price;
    }

    try {
        let html: string | null = null;
        // shops behind PRICE_PROXY block direct requests anyway – go straight to fetchHtml
        if (!usesPriceProxy(new URL(url))) {
            try {
                const response = await fetch(url, {
                    headers: {
                        "User-Agent": "Mozilla/5.0 (compatible; Wishlist-PriceBot/1.0)"
                    },
                    signal: AbortSignal.timeout(15_000)
                });
                if (response.ok) html = await response.text();
            } catch {
                // handled by the fallback below
            }
        }

        // Many shops (e.g. lego.com) block simple bot requests with 403 –
        // retry with browser-like headers, like the product fetch in /api/product does.
        if (html === null) {
            const resp = await fetchHtml(url, 15_000);
            html = resp?.body ?? null;
        }

        const metadata = html !== null ? await scraper({ html, url }) : null;
        const numericValue = metadata?.price ? Math.round(parseFloat(metadata.price) * 100) : NaN;
        if (metadata?.currency && !isNaN(numericValue) && numericValue > 0) {
            return { value: numericValue, currency: metadata.currency };
        }

        // Shopify shops: product JSON when the page is blocked or has no readable price
        const shopify = await fetchShopifyProduct(url);
        return shopify?.price ?? null;
    } catch (err) {
        logger.warn({ url, err }, "price-updater: failed to fetch price for url");
        return null;
    }
}

/**
 * Runs the automatic price update for all unclaimed items that have a URL.
 * Only writes to the DB when the price actually changed.
 * Returns the number of items whose price was updated.
 */
export async function runPriceUpdate(): Promise<number> {
    logger.info("price-updater: starting automatic price update run");

    const items = await client.item.findMany({
        where: {
            url: { not: null },
            claims: { none: {} }
        },
        include: {
            itemPrice: true
        }
    });

    if (items.length === 0) {
        logger.info("price-updater: no unclaimed items with URLs found");
        return 0;
    }

    logger.info(`price-updater: checking prices for ${items.length} unclaimed item(s)`);

    let updatedCount = 0;

    for (const item of items) {
        const fetched = await fetchPriceForUrl(item.url!);
        if (!fetched) continue;

        const currentValue = item.itemPrice?.value ?? null;
        const currentCurrency = item.itemPrice?.currency ?? null;

        if (fetched.value === currentValue && fetched.currency === currentCurrency) {
            continue;
        }

        if (item.itemPriceId) {
            await client.itemPrice.update({
                where: { id: item.itemPriceId },
                data: { value: fetched.value, currency: fetched.currency }
            });
        } else {
            const created = await client.itemPrice.create({
                data: { value: fetched.value, currency: fetched.currency }
            });
            await client.item.update({
                where: { id: item.id },
                data: { itemPriceId: created.id }
            });
        }

        updatedCount++;
        logger.info(
            { itemId: item.id, oldValue: currentValue, newValue: fetched.value, currency: fetched.currency },
            "price-updater: price changed, updated"
        );
    }

    logger.info(`price-updater: run complete – ${updatedCount} item(s) updated`);
    return updatedCount;
}
