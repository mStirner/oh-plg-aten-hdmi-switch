const { Switch } = require("./lib/switch.js");
const { definition } = require("./lib/endpoint.js");
const { pick, check } = require("./lib/interface.js");


function label(item, key) {
    return item?.labels?.value?.(key) ?? null;
}

// params array ([{ key, value }]) -> object
function lean(params) {
    return Array.from(params || []).filter(Boolean).reduce((obj, { key, value }) => {
        obj[key] = value;
        return obj;
    }, {});
}


module.exports = (info, logger, init) => {
    return init([
        "devices",
        "endpoints"
    ], (scope, [
        C_DEVICES,
        C_ENDPOINTS
    ]) => {

        // device _id -> { device, sw, endpoint }
        const switches = new Map();


        const setState = (entry, alias, value) => {

            let state = entry.endpoint?.states.find((state) => state.alias === alias);

            if (state && value !== null && value !== undefined && state.value !== value) {
                state.value = value;
            }

        };

        const status = (entry, { input, output, mode, goto: goTo }) => {
            setState(entry, "INPUT", input);
            setState(entry, "OUTPUT", output);
            setState(entry, "MODE", mode);
            setState(entry, "GOTO", goTo);
        };


        const execute = async (entry, alias, params) => {

            let { sw } = entry;

            switch (alias) {

                case "INPUT":
                    await sw.input(params.input ?? params.port);
                    setState(entry, "INPUT", Number(params.input ?? params.port));
                    break;

                case "NEXT":
                    await sw.next();
                    sw.read().catch(() => { });
                    break;

                case "PREVIOUS":
                    await sw.previous();
                    sw.read().catch(() => { });
                    break;

                case "OUTPUT_ON":
                    await sw.output(true);
                    setState(entry, "OUTPUT", true);
                    break;

                case "OUTPUT_OFF":
                    await sw.output(false);
                    setState(entry, "OUTPUT", false);
                    break;

                case "MODE":
                    await sw.mode(params.mode, params.port);
                    setState(entry, "MODE", String(params.mode).toLowerCase());
                    break;

                case "GOTO_ON":
                    await sw.goto(true);
                    setState(entry, "GOTO", true);
                    break;

                case "GOTO_OFF":
                    await sw.goto(false);
                    setState(entry, "GOTO", false);
                    break;

                default:
                    throw Object.assign(new Error(`Unknown command "${alias}"`), { code: "EINVALID" });

            }

        };


        const handlers = (entry) => {
            entry.endpoint.commands.forEach((cmd) => {
                cmd.setHandler(async ({ params }, done) => {
                    try {

                        if (entry.device.enabled === false) {
                            throw Object.assign(new Error(`"${entry.device.name}" is disabled`), { code: "EDISABLED" });
                        }

                        await execute(entry, cmd.alias, lean(params));
                        done(null, true);

                    } catch (err) {

                        logger.warn(`Command "${cmd.alias}" on "${entry.device.name}" failed: ${err.message}`);
                        done(err, false);

                    }
                });
            });
        };


        const setup = (device) => {

            if (switches.has(device._id)) {
                return;
            }

            if (device.enabled === false) {
                return logger.debug(`"${device.name}" is disabled`);
            }

            // ETHERNET (ser2net/socat/adapter) first, SERIAL for later use
            let iface = pick(device);

            if (!iface) {
                return logger.warn(`"${device.name}" has no usable interface (ETHERNET tcp to a RS-232-to-TCP bridge, or SERIAL)`);
            }

            if (iface.type === "SERIAL") {

                logger.info(`"${device.name}" uses its SERIAL interface (${iface.settings?.device}), this needs serial support in the connector`);

                check(iface).forEach((issue) => {
                    logger.warn(`"${device.name}" SERIAL interface: ${issue}`);
                });

            }

            // number of inputs: label "hdmi-switch=<n>", default 8 (VS0801H)
            let ports = Number(label(device, "hdmi-switch")) || 8;

            let entry = {
                device,
                sw: new Switch(iface, { logger, name: device.name, ports }),
                endpoint: null
            };

            switches.set(device._id, entry);

            entry.sw.on("status", (s) => status(entry, s));

            C_ENDPOINTS.found({
                device: device._id
            }, (endpoint) => {

                if (entry.endpoint === endpoint) {
                    return;
                }

                entry.endpoint = endpoint;
                handlers(entry);

            }, async () => {
                try {

                    await C_ENDPOINTS.add(definition(device, ports, iface));
                    logger.info(`Endpoint "${device.name}" added`);

                } catch (err) {

                    logger.error(err, `Could not add endpoint for "${device.name}"`);

                }
            });

            entry.sw.start();

        };

        const teardown = (device) => {

            let entry = switches.get(device?._id);

            if (entry) {
                entry.sw.stop();
                switches.delete(device._id);
            }

        };


        C_DEVICES.found({
            labels: [
                "aten=true"
            ]
        }, setup);

        C_DEVICES.events.on("remove", teardown);

        // enabled/disabled
        C_DEVICES.events.on("update", (device) => {

            if (label(device, "aten") !== "true") {
                return;
            }

            if (device.enabled === false) {
                teardown(device);
            } else {
                setup(device);
            }

        });

    });
};
