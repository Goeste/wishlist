import { client } from "./prisma";
import { logger } from "./logger";
import { cleanUrl } from "$lib/url-cleaner";

/**
 * Removes tracking and bot-challenge parameters from links stored before cleaning
 * was added (see $lib/url-cleaner). Idempotent – runs once at server start.
 */
export const cleanStoredItemUrls = async () => {
    const items = await client.item.findMany({
        where: { url: { contains: "?" } },
        select: { id: true, url: true }
    });
    let cleaned = 0;
    for (const item of items) {
        const url = cleanUrl(item.url);
        if (url && url !== item.url) {
            await client.item.update({ where: { id: item.id }, data: { url } });
            cleaned++;
        }
    }
    if (cleaned > 0) logger.info({ cleaned }, "items: removed tracking parameters from stored links");
};
