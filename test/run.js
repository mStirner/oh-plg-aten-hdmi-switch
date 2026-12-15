// Tests with a fake ATEN VS0801H (test/fake-switch.js, line protocol over TCP like ser2net)
// and the real item classes of the backend. Components are mocked, no database/connector needed.
//
// OH_BACKEND=/path/to/OpenHaus/backend npm test

const { test, after } = require("node:test");
const assert = require("assert");
const path = require("path");
const net = require("net");
const { EventEmitter } = require("events");

const BACKEND = process.env.OH_BACKEND || path.resolve(__dirname, "../../../backend");

process.env.COMMAND_RESPONSE_TIMEOUT ||= "5000";

const req = (file) => require(path.join(BACKEND, file));

const Item = req("system/component/class.item.js");
const Device = req("components/devices/class.device.js");
const Interface = req("components/devices/class.interface.js");
const Endpoint = req("components/endpoints/class.endpoint.js");
const Command = req("components/endpoints/class.command.js");

const { parseStatus, TIMING } = require("../lib/switch.js");
const { FakeSwitch } = require("./fake-switch.js");
const { serial, pick, check } = require("../lib/interface.js");
const plugin = require("../index.js");

TIMING.RECONNECT.splice(0, TIMING.RECONNECT.length, 0.05);
TIMING.READ_QUIET = 100;

const LOG = [];
const logger = ["trace", "verbose", "debug", "info", "warn", "error"].reduce((obj, level) => {
    obj[level] = (...args) => {
        let msg = args.map((a) => a instanceof Error ? a.message : (typeof a === "object" ? JSON.stringify(a) : a)).join(" ");
        LOG.push([level, msg]);
        if (process.env.VERBOSE === "1" || level === "error") {
            console.log(`  [${level}] ${msg}`);
        }
    };
    return obj;
}, {});

// bridge -> fake switch (like the connector)
const PORTS = new Map();

Interface.prototype.bridge = function () {
    return net.connect(PORTS.get(this.settings.host) || 1, "127.0.0.1");
};

function component(name, Cls) {

    const events = new EventEmitter();
    const items = [];
    const updates = [];

    if (Cls) {
        Object.defineProperty(Cls, "scope", {
            value: { logger, events, update: async () => { } },
            configurable: true
        });
    }

    const schema = Cls ? Item.schema().concat(Cls.schema()) : null;

    const matches = (filter, target) => {
        let found = false;
        let loop = (filter, target) => {
            for (let key in filter) {
                if (key === "labels" && Array.isArray(filter[key]) && Array.isArray(target[key])) {
                    found = filter[key].every((label) => target[key]?.toString().includes(label));
                    return;
                }
                if (typeof filter[key] === "object") {
                    loop(filter[key], target?.[key]);
                    return;
                }
                if (!target || !Object.hasOwnProperty.call(target, key)) {
                    found = false;
                    return;
                }
                found = filter[key] === target[key];
                if (!found) {
                    return;
                }
            }
        };
        loop(filter, target);
        return found;
    };

    // like the backend: Proxy whose get trap runs a RegExp on the property (throws on Symbols)
    const proxied = new Proxy(items, {
        get: (target, prop) => {
            new RegExp(/^\d+$/).test(prop);
            return target[prop];
        }
    });

    return {
        name,
        items: proxied,
        events,
        updates,
        async add(data) {

            let item = data;

            if (schema) {
                let { error, value } = schema.validate(data);
                if (error) {
                    throw new Error(`[${name}] ${error.message}`);
                }
                item = new Cls(value);
            }

            items.push(item);
            events.emit("add", item);

            return item;

        },
        async update(_id, data) {

            let item = items.find((i) => i._id === _id);

            updates.push({ _id, data: JSON.parse(JSON.stringify(data)) });

            if (data.labels && Cls) {
                let { value } = schema.validate({ ...JSON.parse(JSON.stringify(item)), labels: data.labels });
                item.labels = new Cls(value).labels;
            }

            ["name", "meta", "enabled"].forEach((key) => {
                if (data[key] !== undefined) {
                    item[key] = data[key];
                }
            });

            events.emit("update", item);
            return item;

        },
        async remove(_id) {
            let index = items.findIndex((i) => i._id === _id);
            let [item] = items.splice(index, 1);
            events.emit("remove", item);
            return item;
        },
        found(filter, cb, nothing) {
            let matched = false;
            items.forEach((item) => {
                if (matches(filter, item)) {
                    matched = true;
                    cb(item);
                }
            });
            if (!matched && nothing instanceof Function) {
                process.nextTick(() => nothing(filter));
            }
            let listener = (item) => matches(filter, item) && cb(item);
            events.on("add", listener);
            return () => events.off("add", listener);
        }
    };

}

const C_DEVICES = component("devices", Device);
const C_ENDPOINTS = component("endpoints", Endpoint);

Object.defineProperty(Command, "scope", {
    value: { logger, events: C_ENDPOINTS.events },
    configurable: true
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 4000, msg = "condition") {
    let start = Date.now();
    while (Date.now() - start < timeout) {
        try {
            if (await fn()) {
                return;
            }
        } catch (err) {
            // retry
        }
        await sleep(15);
    }
    throw new Error(`Timeout waiting for ${msg}`);
}

const trigger = (endpoint, alias, params = {}) => new Promise((resolve) => {
    if (!Array.isArray(params)) {
        params = Object.entries(params).map(([key, value]) => ({ key, value }));
    }
    endpoint.commands.find((c) => c.alias === alias).trigger(params, (err, ok) => resolve({ err, ok }));
});

const value = (endpoint, alias) => endpoint?.states.find((s) => s.alias === alias)?.value;

let fake = null;
let device = null;
let endpoint = null;

after(async () => {
    await fake?.close();
    setTimeout(() => process.exit(0), 50).unref();
});


test("parseStatus: best effort", () => {
    assert.deepStrictEqual(parseStatus("read\r\nInput: port 02\r\nOutput: ON\r\nMode: Next\r\nGoto: OFF\r\n"), {
        input: 2, output: true, mode: "next", goto: false, raw: "read\r\nInput: port 02\r\nOutput: ON\r\nMode: Next\r\nGoto: OFF"
    });
    assert.strictEqual(parseStatus("something else").input, null);
});

test("SERIAL interface: 19200 cs8, valid backend schema, ETHERNET preferred", () => {

    let iface = serial();
    let { error, value } = Interface.schema().validate(iface);
    assert.ifError(error);
    assert.deepStrictEqual(
        [value.settings.device, value.settings.baudRate, value.settings.dataBits, value.settings.stopBits, value.settings.parity],
        ["/dev/ttyUSB0", 19200, 8, 1, "none"]
    );
    assert.deepStrictEqual(check(value), []);

    // backend default is 9600
    let { value: wrong } = Interface.schema().validate({ type: "SERIAL", settings: { device: "/dev/ttyS0" } });
    assert.deepStrictEqual(check(wrong), ["baudRate=9600 (expected 19200)"]);
    assert.deepStrictEqual(check({ type: "SERIAL", settings: {} }), ["device missing (e.g. /dev/ttyUSB0)"]);

    let eth = { type: "ETHERNET", settings: { socket: "tcp", host: "h", port: 1 } };
    assert.strictEqual(pick({ interfaces: [iface, eth] }), eth);
    assert.strictEqual(pick({ interfaces: [iface] }), iface);
    assert.strictEqual(pick({ interfaces: [] }), null);

});

test("device with labels: endpoint, status from read", async () => {

    fake = await new FakeSwitch().listen();
    PORTS.set("10.2.0.1", fake.port);
    fake.input = 3;

    await new Promise((resolve) => plugin({}, logger, (intents, cb) => {
        assert.deepStrictEqual(intents, ["devices", "endpoints"]);
        cb({}, [C_DEVICES, C_ENDPOINTS]);
        resolve();
    }));

    device = await C_DEVICES.add({
        name: "HDMI Switch",
        interfaces: [
            serial("/dev/ttyUSB0"),
            { type: "ETHERNET", settings: { socket: "tcp", host: "10.2.0.1", port: 4001 } }
        ],
        labels: ["aten=true", "hdmi-switch=8"]
    });

    await waitFor(() => (endpoint = C_ENDPOINTS.items.find((e) => e.device === device._id)), 2000, "endpoint");
    await waitFor(() => value(endpoint, "INPUT") === 3, 2000, "input from read");

    assert.strictEqual(value(endpoint, "OUTPUT"), true);
    assert.strictEqual(value(endpoint, "MODE"), "next");
    assert.strictEqual(value(endpoint, "GOTO"), false);
    assert.strictEqual(endpoint.commands.find((c) => c.alias === "INPUT").params[0].enum.length, 8);

    // ETHERNET is used, even when SERIAL comes first
    let ethernet = device.interfaces.find((i) => i.type === "ETHERNET");
    endpoint.commands.forEach((cmd) => assert.strictEqual(cmd.interface, ethernet._id));

});

test("commands: input, next/previous, output, mode, goto", async () => {

    let res = await trigger(endpoint, "INPUT", { input: "5" });
    assert.ifError(res.err);
    assert.strictEqual(fake.input, 5);
    assert.strictEqual(value(endpoint, "INPUT"), 5);
    assert.ok(fake.received.includes("sw i05"));

    res = await trigger(endpoint, "NEXT");
    assert.ifError(res.err);
    await waitFor(() => value(endpoint, "INPUT") === 6, 2000, "next via read");

    res = await trigger(endpoint, "PREVIOUS");
    assert.ifError(res.err);
    await waitFor(() => value(endpoint, "INPUT") === 5, 2000, "previous via read");

    res = await trigger(endpoint, "OUTPUT_OFF");
    assert.ifError(res.err);
    assert.strictEqual(fake.output, false);
    assert.strictEqual(value(endpoint, "OUTPUT"), false);

    res = await trigger(endpoint, "MODE", { mode: "auto", port: "2" });
    assert.ifError(res.err);
    assert.ok(fake.received.includes("swmode i02 auto"));

    res = await trigger(endpoint, "GOTO_ON");
    assert.ifError(res.err);
    assert.strictEqual(fake.goto, true);

    // invalid
    res = await trigger(endpoint, "INPUT", { input: "9" });
    assert.strictEqual(res.err?.code, "EINVALID");
    res = await trigger(endpoint, "MODE", { mode: "auto" });
    assert.strictEqual(res.err?.code, "EINVALID");

});

test("commands are queued (one at a time)", async () => {

    let results = await Promise.all([1, 2, 3, 4].map((n) => trigger(endpoint, "INPUT", { input: String(n) })));
    results.forEach(({ err }) => assert.ifError(err));
    assert.strictEqual(fake.input, 4);
    assert.deepStrictEqual(fake.received.slice(-4), ["sw i01", "sw i02", "sw i03", "sw i04"]);

});

test("connection lost: reconnect, commands work again", async () => {

    fake.drop();
    await sleep(200);

    let res = await trigger(endpoint, "INPUT", { input: "7" });
    assert.ifError(res.err);
    assert.strictEqual(fake.input, 7);

});

test("disabled: disconnected, commands rejected; enabled: works", async () => {

    await C_DEVICES.update(device._id, { enabled: false });
    await waitFor(() => fake.clients.size === 0, 2000, "closed");

    let res = await trigger(endpoint, "INPUT", { input: "1" });
    assert.strictEqual(res.err?.code, "EDISABLED");

    await C_DEVICES.update(device._id, { enabled: true });
    await waitFor(() => fake.clients.size === 1, 2000, "connected");

    res = await trigger(endpoint, "INPUT", { input: "1" });
    assert.ifError(res.err);
    assert.strictEqual(fake.input, 1);

});
