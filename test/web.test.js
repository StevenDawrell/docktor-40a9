// WebUSB cannot cancel transfers. A read that timed out must not swallow the next answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebTransport, BRIDGE, AUDIO } from '../web/js/usb.js';

const setNavigator = (v) => Object.defineProperty(globalThis, 'navigator', { value: v, configurable: true });
test('a late answer reaches the next read', async () => {
  const waiting = [], cleared = [];
  const ep = (endpointNumber, direction, type) => ({ endpointNumber, direction, type });
  const dev = { vendorId: BRIDGE[0], productId: BRIDGE[1], opened: true,
    configuration: { interfaces: [{ interfaceNumber: 0, alternate: { interfaceClass: 255, endpoints: [ep(1, 'out', 'bulk'), ep(2, 'in', 'bulk'), ep(3, 'in', 'interrupt')] } }] },
    transferIn: () => new Promise((res) => waiting.push((b) => res({ status: 'ok', data: new DataView(Uint8Array.from(b).buffer) }))),
    clearHalt: async (dir, n) => { cleared.push(dir + n); } };
  setNavigator({ usb: { getDevices: async () => [dev] } });
  const d = await new WebTransport(async () => {}).open(BRIDGE);
  await assert.rejects(d.bulkIn(0x83, 3, 10), /keine Antwort/);
  const next = d.bulkIn(0x83, 3, 500); waiting[0]([0x25, 1, 0]);
  assert.deepEqual(Array.from(await next), [0x25, 1, 0]); assert.equal(waiting.length, 1);
  await d.clear(0); assert.deepEqual(cleared, ['out1', 'in2']);
});
test('a browser without WebHID says so', async () => {
  setNavigator({ usb: { getDevices: async () => [] } });
  await assert.rejects(new WebTransport(async () => {}).open(AUDIO), /Nimm die Android-App/);
});
