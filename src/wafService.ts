/**
 * Cloudflare IP List Integration Service
 * Handles adding IPs to the Cloudflare List and cleaning up old entries.
 */

const CF_API_BASE = 'https://api.cloudflare.com/client/v4';

// Marker in the comment of every item this worker adds. Cleanup only removes
// items that carry it, so entries added to the list by hand are left alone.
const HONEYPOT_COMMENT_MARKER = 'Added by Honeypot';

// How long a blocked IP stays in the list (the cron trigger removes older items)
const RETENTION_MS = 3 * 60 * 60 * 1000;

// Cloudflare caps the page size of the list items endpoint at 500
const LIST_PAGE_SIZE = 500;

// In-memory cache for the current worker isolate to reduce redundant API calls:
// IP -> time it was added. Entries expire before the cleanup can remove the IP
// from the list, so an attacker who keeps probing is added again.
const addedIpsCache = new Map<string, number>();
const CACHE_TTL_MS = 60 * 60 * 1000;

function isCachedRecently(ip: string, now: number): boolean {
    const addedAt = addedIpsCache.get(ip);
    if (addedAt === undefined) return false;
    if (now - addedAt < CACHE_TTL_MS) return true;
    addedIpsCache.delete(ip);
    return false;
}

interface CloudflareResponse<T> {
    success: boolean;
    errors: { code: number; message: string }[];
    messages: string[];
    result: T;
}

interface ListItem {
    id: string;
    ip: string;
    comment?: string;
    created_on: string;
}

interface ListItemsResponse extends CloudflareResponse<ListItem[]> {
    result_info?: { cursors?: { after?: string } };
}

// Loose check that the value is an IPv4 or IPv6 address before sending it to the API
function looksLikeIp(ip: string): boolean {
    const octets = ip.split('.');
    const isIpv4 = octets.length === 4 && octets.every(o => /^\d{1,3}$/.test(o) && Number(o) <= 255);
    return isIpv4 || (ip.includes(':') && /^[0-9a-fA-F:.]+$/.test(ip));
}

/**
 * Add an IP address to the Honeypot IP List
 */
export async function addIpToList(ip: string, reason: string, env: any): Promise<void> {
    if (!looksLikeIp(ip)) {
        console.warn(`Not an IP address, skipping IP block: ${ip}`);
        return;
    }

    // Check local cache first to avoid redundant API calls
    const now = Date.now();
    if (isCachedRecently(ip, now)) {
        return;
    }

    let apiToken = await env.HONEYPOT_CONFIG?.get('CF_API_TOKEN');
    let accountId = await env.HONEYPOT_CONFIG?.get('CF_ACCOUNT_ID');
    let listId = await env.HONEYPOT_CONFIG?.get('CF_LIST_ID');

    if (!apiToken) apiToken = env.CF_API_TOKEN;
    if (!accountId) accountId = env.CF_ACCOUNT_ID;
    if (!listId) listId = env.CF_LIST_ID;

    if (!apiToken || !accountId || !listId) {
        console.warn('Missing Cloudflare configuration for IP List, skipping IP block');
        return;
    }

    try {
        const url = `${CF_API_BASE}/accounts/${accountId}/rules/lists/${listId}/items`;

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiToken}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify([{
                ip: ip,
                comment: `[${reason}] - ${new Date().toISOString()} - ${HONEYPOT_COMMENT_MARKER}`
            }]),
        });

        const data = await response.json() as CloudflareResponse<any>;
        
        if (data.success) {
            console.log(`Added IP ${ip} to Cloudflare List`);
            addedIpsCache.set(ip, now);
        } else {
            // Check if error is because IP already exists (Cloudflare Error 10022 or similar message)
            const isDuplicate = (data.errors ?? []).some(e => e.message?.includes('already exists') || e.code === 10022);
            if (isDuplicate) {
                addedIpsCache.set(ip, now);
            } else {
                console.log(`Failed to add IP to list:`, data.errors);
            }
        }
    } catch (error) {
        console.error('Failed to add IP to Cloudflare List:', error);
    }
}

/**
 * Clean up IPs older than 3 hours from the list
 */
export async function cleanupOldIps(env: any): Promise<void> {
    let apiToken = await env.HONEYPOT_CONFIG?.get('CF_API_TOKEN');
    let accountId = await env.HONEYPOT_CONFIG?.get('CF_ACCOUNT_ID');
    let listId = await env.HONEYPOT_CONFIG?.get('CF_LIST_ID');

    if (!apiToken) apiToken = env.CF_API_TOKEN;
    if (!accountId) accountId = env.CF_ACCOUNT_ID;
    if (!listId) listId = env.CF_LIST_ID;

    if (!apiToken || !accountId || !listId) {
        console.warn('Missing Cloudflare configuration for IP List, skipping cleanup');
        return;
    }

    try {
        // Walk every page: the endpoint returns at most LIST_PAGE_SIZE items per call
        const items: ListItem[] = [];
        let cursor: string | undefined;
        do {
            const params = new URLSearchParams({ per_page: String(LIST_PAGE_SIZE) });
            if (cursor) params.set('cursor', cursor);
            const url = `${CF_API_BASE}/accounts/${accountId}/rules/lists/${listId}/items?${params}`;
            const response = await fetch(url, {
                headers: {
                    'Authorization': `Bearer ${apiToken}`,
                    'Content-Type': 'application/json',
                },
            });

            const data = await response.json() as ListItemsResponse;
            if (!data.success) {
                throw new Error(`Failed to fetch list items: ${JSON.stringify(data.errors)}`);
            }
            items.push(...(data.result ?? []));
            cursor = data.result_info?.cursors?.after;
        } while (cursor);

        if (items.length === 0) return;

        const cutoff = Date.now() - RETENTION_MS;

        // Only items this worker added: the list may also hold entries added by hand
        const itemsToDelete = items.filter(item =>
            item.comment?.includes(HONEYPOT_COMMENT_MARKER) && new Date(item.created_on).getTime() < cutoff
        );

        if (itemsToDelete.length > 0) {
            const deleteUrl = `${CF_API_BASE}/accounts/${accountId}/rules/lists/${listId}/items`;

            // The API requires {"items":[{"id":"..."}]} or similar body depending on the exact list type,
            // but for custom lists the standard is an items array with ids.
            const payload = {
                items: itemsToDelete.map(i => ({ id: i.id }))
            };

            const deleteResponse = await fetch(deleteUrl, {
                method: 'DELETE',
                headers: {
                    'Authorization': `Bearer ${apiToken}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload)
            });

            const deleteData = await deleteResponse.json() as CloudflareResponse<any>;
            if (deleteData.success) {
                console.log(`Cleaned up ${itemsToDelete.length} old IPs from Cloudflare List`);
            } else {
                console.error(`Failed to delete old IPs:`, deleteData.errors);
            }
        } else {
            console.log('No old IPs found to clean up.');
        }
    } catch (error) {
        console.error('Failed to cleanup old IPs:', error);
    }
}
