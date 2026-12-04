import { env } from "$env/dynamic/private";
import { fetchHtml } from "./http";

/**
 * Shopify shops (stoov, flipper.net, ...) publish every product as JSON at
 * /products/<handle>.js – the same data their themes use. It is read when the
 * product page itself yields no price (bot check, JavaScript-only price, ...).
 */

interface ShopifyVariant {
    id: number;
    price: number; // minor units
    available?: boolean;
}

interface ShopifyProduct {
    title?: string;
    featured_image?: string;
    variants?: ShopifyVariant[];
}

export interface ShopifyInfo {
    name: string | null;
    imageUrl: string | null;
    /** price in minor units (cents) */
    price: { value: number; currency: string };
}

const PRODUCT_PATH = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/(?:collections\/[^/]+\/)?products\/([^/?#.]+)\/?$/i;

/** The product handle of a Shopify-style product link ("/products/kokoon-xl-s3-core"), if any */
export const shopifyHandle = (url: URL) => url.pathname.match(PRODUCT_PATH)?.[1] ?? null;

const fetchCurrency = async (origin: string) => {
    const resp = await fetchHtml(`${origin}/cart.js`, 10_000, 1);
    try {
        const cart = resp ? JSON.parse(resp.body) : null;
        if (typeof cart?.currency === "string" && /^[A-Z]{3}$/.test(cart.currency)) return cart.currency as string;
    } catch {
        // not JSON
    }
    return env.DEFAULT_CURRENCY || "EUR";
};

export const fetchShopifyProduct = async (rawUrl: string): Promise<ShopifyInfo | null> => {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return null;
    }
    const handle = shopifyHandle(url);
    if (!handle) return null;

    const resp = await fetchHtml(`${url.origin}/products/${handle}.js`, 15_000, 2);
    if (!resp) return null;

    let product: ShopifyProduct;
    try {
        product = JSON.parse(resp.body);
    } catch {
        return null; // not a Shopify shop
    }
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variants.length === 0) return null;

    // the variant from the link, otherwise the one the product page shows: the first available
    const wanted = url.searchParams.get("variant");
    const variant =
        variants.find((v) => String(v.id) === wanted) ?? variants.find((v) => v.available !== false) ?? variants[0];
    if (typeof variant.price !== "number" || variant.price <= 0) return null;

    const image = product.featured_image ? new URL(product.featured_image, url.origin).href : null;
    return {
        name: product.title?.trim() || null,
        imageUrl: image,
        price: { value: Math.round(variant.price), currency: await fetchCurrency(url.origin) }
    };
};
