import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(join(process.argv[2], 'js', file), 'utf8').replaceAll('\r\n', '\n');
const assets = read('assets.js');
const storage = read('storage.js');
const noop = () => {};

function section(source, start, end) {
    const i = source.indexOf(start);
    const j = source.indexOf(end, i + start.length);
    assert.ok(i >= 0 && j > i, 'Missing uBO code near ' + start);
    return source.slice(i, j);
}

test('diff updater holds two slots through text requests and writes, hard before soft', async () => {
    const sent = [], updated = [];
    let worker, finishWrite, done = false;
    const jobs = (keys, fetch) => Array.from(keys, assetKey => ({ assetKey, fetch }));
    runInNewContext(section(assets, 'let pendingOps = 0;', '    }).catch(reason => {'), {
        toHardUpdate: jobs('abc', true), toSoftUpdate: jobs('def', false),
        updaterUpdated: updated, resolve: () => { done = true; }, ubolog: noop,
        Worker: class {
            constructor() { worker = this; }
            postMessage(data) { sent.push(data.assetKey); }
            terminate() {}
        },
        assetCacheRead: async () => ({ content: 'list' }),
        assetCacheWrite: () => new Promise(resolve => { finishWrite = resolve; }),
        extractMetadataFromList: () => ({}), assetCacheSetDetails: noop,
    });
    const send = data => worker.onmessage({ data });
    await send({ what: 'ready' });
    assert.equal(sent.join(''), 'ab');
    await send({ assetKey: 'a', status: 'needtext' });
    await tick();
    assert.equal(sent.join(''), 'aba');
    const writing = send({ assetKey: 'a', status: 'updated', text: 'patched' });
    await send({ assetKey: 'b', error: 'offline' });
    await send({ assetKey: 'c', status: 'skipped' });
    assert.equal(sent.join(''), 'abac');
    finishWrite();
    await writing;
    assert.deepEqual(updated, ['a']);
    assert.equal(sent.join(''), 'abacde');
    await send({ assetKey: 'e', status: 'skipped' });
    assert.equal(sent.join(''), 'abacdef');
    await send({ assetKey: 'f', status: 'skipped' });
    assert.equal(done, false);
    await send({ assetKey: 'd', status: 'skipped' });
    assert.equal(done, true);
});

test('reload bounds reads and writes, keeps usable rules and records missing lists', async () => {
    const applied = [], missingListKeys = [];
    let active = 0, peak = 0;
    const µb = {
        readyToFilter: true, compiledFormatChanged: true, badLists: new Map(),
        inMemoryFilters: ['local'], inMemoryFiltersCompiled: 'local',
        applyCompiledFilters: text => applied.push(text), isTrustedList: () => false,
        extractFilterListMetadata: noop, compileFilters: text => text,
    };
    const io = {
        async get(assetKey) {
            if ( assetKey === 'missing' ) { throw Error('missing'); }
            peak = Math.max(peak, ++active);
            await tick();
            return { content: assetKey };
        },
        async toCache(path) {
            await tick();
            active--;
            if ( path === 'compiled/b' ) { throw Error('write failed'); }
        },
    };
    const context = { µb, io, ubolog: noop, missingListKeys, applyCompiledFilters: (_, text) => applied.push(text) };
    runInNewContext(section(storage, 'µb.getCompiledFilterList = async', '\n};') + '\n};', context);
    const load = runInNewContext('lists => {\n' +
        section(storage, 'const listKeys = [];', '    µb.loadFilterLists = function'), context);
    await load({ a: {}, missing: {}, b: {}, hidden: { off: true }, c: {}, d: {} });
    assert.equal(peak, 2);
    assert.equal(active, 0);
    assert.deepEqual(applied.sort(), ['a', 'b', 'c', 'd', 'local']);
    assert.deepEqual(missingListKeys, ['missing']);
    µb.inMemoryFilters = [];
    assert.equal((await load({})).length, 0);
});

test('automatic updates invalidate immediately and resume snapshots even after an empty batch', async () => {
    let removals = 0, timers = 0, writes = 0;
    const µb = {
        selfieIsInvalid: false, ardiaBuiltFrom: { chosen: ['a'], missing: [] },
        availableFilterLists: { a: {} }, inMemoryFilters: [], systemSettings: {},
        hiddenSettings: { selfieDelayInSeconds: 3, manualUpdateAssetFetchPeriod: 1 },
    };
    const io = { remove: () => removals++, toCache: async () => writes++ };
    const engine = { toSelfie: () => ({}) };
    const context = {
        µb, io, assets: io, updaterStatus: 'updating', updaterAssetDelay: 5000, ubolog: noop,
        staticExtFilteringEngine: engine, staticNetFilteringEngine: engine,
        vAPI: {
            alarms: { create: noop, clear: noop },
            defer: { create: () => ({ off: noop, offon: () => timers++ }) },
        },
    };
    runInNewContext(section(assets, 'assets.ardiaUpdateInProgress =', '\n};') + '\n};', context);
    assert.equal(io.isUpdating(), false);
    runInNewContext(section(storage, 'const create = async function() {', '\n}'), context);
    µb.selfieManager.destroy();
    µb.selfieManager.destroy();
    await µb.selfieManager.create();
    assert.deepEqual([removals, timers, writes], [1, 0, 0]);
    context.updaterStatus = undefined;
    const finish = runInNewContext('(function(topic, details) {\n' +
        section(storage, "if ( topic === 'after-assets-updated' )", 'this.scheduleAssetUpdater();') + '}})', context);
    finish.call(µb, 'after-assets-updated', { assetKeys: [] });
    assert.equal(timers, 1);
    await µb.selfieManager.create();
    assert.equal(writes, 3);
    assert.equal(µb.selfieIsInvalid, false);
});
