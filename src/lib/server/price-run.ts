import { logger } from "./logger";
import { runPriceUpdate } from "./price-updater";
import { runPriceCompare } from "./price-compare";

/**
 * Price update + price comparison, never more than one at a time
 * (manual "update prices now" clicks, several tabs, the scheduler).
 */
let current: Promise<{ updated: number; compared: number }> | null = null;

export const isPriceRunActive = () => current !== null;

/** Runs both steps; returns null without doing anything if a run is already active. */
export const runPricesExclusive = async (source: "manual" | "scheduler") => {
    if (current) {
        logger.info({ source }, "price-run: a run is already active, skipping");
        return null;
    }
    current = (async () => {
        const updated = await runPriceUpdate();
        // no-op unless the price comparison feature is enabled
        const compared = await runPriceCompare();
        return { updated, compared };
    })();
    try {
        return await current;
    } finally {
        current = null;
    }
};
