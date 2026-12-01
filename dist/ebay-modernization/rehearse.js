import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { Command } from 'commander';
import { readActiveCatalog } from './catalog.js';
import { compareCatalog, readReference } from './stock.js';
async function readText(stream, maxBytes) {
    let size = 0;
    const chunks = [];
    for await (const chunk of stream) {
        size += chunk.byteLength;
        if (size > maxBytes)
            throw new Error('INPUT_TOO_LARGE');
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
}
async function readJsonFile(path) {
    return JSON.parse(await readText(createReadStream(path), 24 * 1024 * 1024));
}
export async function sandboxCatalog(sellerId, token, fetchImpl = fetch) {
    if (!token || token.length > 12_000 || /\s/u.test(token))
        throw new Error('INVALID_SANDBOX_TOKEN');
    // Only the catalog query can reach this transport. The mutation preview is
    // constructed after the final read and never supplied to fetch.
    return readActiveCatalog(sellerId, async (request) => {
        const response = await fetchImpl('https://graphqlapi.sandbox.ebay.com/graphql', {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
            headers: {
                Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
                Accept: 'application/json', 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
            },
            body: JSON.stringify(request),
        });
        if (!response.ok || !response.body)
            throw new Error('SANDBOX_READ_FAILED');
        const stream = Readable.fromWeb(response.body);
        return JSON.parse(await readText(stream, 2 * 1024 * 1024));
    });
}
export async function replayCatalog(sellerId, pages) {
    if (!Array.isArray(pages) || pages.length > 50)
        throw new Error('INVALID_REPLAY');
    let index = 0;
    const result = await readActiveCatalog(sellerId, async () => {
        if (index >= pages.length)
            throw new Error('MISSING_PAGE');
        return pages[index++];
    });
    if (index !== pages.length)
        throw new Error('EXTRA_PAGE');
    return result;
}
async function runCli() {
    const cli = new Command().name('ebay-catalog-stock').description('Compare Sandbox catalog reads and preview a stock update');
    cli.command('sandbox <reference>').description('Read the pinned Sandbox seller. Supply a short-lived token on stdin.')
        .action(async (file) => {
        const reference = readReference(await readJsonFile(file));
        if (process.stdin.isTTY)
            throw new Error('TOKEN_PIPE_REQUIRED');
        const token = (await readText(process.stdin, 12_000)).trim();
        report(compareCatalog(reference, await sandboxCatalog(reference.sellerId, token)));
    });
    cli.command('replay <reference> <pages>').description('Run the same comparison on saved GraphQL responses')
        .action(async (file, pages) => {
        const reference = readReference(await readJsonFile(file));
        report(compareCatalog(reference, await replayCatalog(reference.sellerId, await readJsonFile(pages))));
    });
    await cli.parseAsync();
}
function report(result) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    if (result.differences.length)
        process.exitCode = 2;
}
if (fileURLToPath(import.meta.url) === resolve(process.argv[1] ?? '')) {
    runCli().catch((error) => {
        // JSON, HTTP and filesystem errors can include untrusted data.
        const message = error instanceof Error && /^[A-Z_]+$/u.test(error.message) ? error.message : 'REHEARSAL_FAILED';
        process.stderr.write(message + '\n');
        process.exitCode = 1;
    });
}
