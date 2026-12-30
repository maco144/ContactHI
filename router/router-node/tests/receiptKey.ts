/** A receipt key for the tests that import this before the router's config. A test key, used nowhere else. */
export const ROUTER_KEY = 'd'.repeat(64);
process.env.ROUTER_RECEIPT_KEY = ROUTER_KEY;
