// Interface selection for the ATEN switch
//
// The RS-232 port of the switch runs with 19200 baud, 8 data bits (cs8), no parity, 1 stop bit, no flow control.
//
// Today the backend `iface.bridge()` and the connector only handle ETHERNET interfaces,
// so the switch is reached through a RS-232-to-TCP bridge (ser2net, socat, USR-TCP232, …).
// A SERIAL interface (USB-RS232 adapter on the connector host) is prepared for later use:
// it is used when the device has no ETHERNET interface, and works as soon as the connector supports serial ports.

const SERIAL = Object.freeze({
    baudRate: 19200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    rtscts: false,
    xon: false,
    xoff: false,
    xany: false
});


/**
 * SERIAL interface object for a device (POST/PATCH /api/devices)
 * @param {String} [path="/dev/ttyUSB0"] Serial device on the connector host
 */
function serial(path = "/dev/ttyUSB0") {
    return {
        type: "SERIAL",
        settings: {
            device: path,
            ...SERIAL
        },
        description: "ATEN RS-232 (19200 8N1)"
    };
}


/**
 * Interface to use: ETHERNET (tcp) first, SERIAL as fallback
 * @param {Object} device
 * @returns {Object|null} interface instance
 */
function pick(device) {

    let list = Array.from(device?.interfaces || []);

    return list.find((iface) => iface.type === "ETHERNET" && (iface.settings?.socket || "tcp") === "tcp")
        || list.find((iface) => iface.type === "SERIAL")
        || null;

}


/**
 * Differences between the SERIAL settings of an interface and the switch (19200, cs8, …)
 * @param {Object} iface
 * @returns {Array} e.g. ["baudRate=9600 (expected 19200)"]
 */
function check(iface) {

    if (iface?.type !== "SERIAL") {
        return [];
    }

    let settings = iface.settings || {};
    let issues = [];

    if (!settings.device) {
        issues.push("device missing (e.g. /dev/ttyUSB0)");
    }

    Object.entries(SERIAL).forEach(([key, expected]) => {
        if (settings[key] !== undefined && settings[key] !== expected) {
            issues.push(`${key}=${settings[key]} (expected ${expected})`);
        }
    });

    return issues;

}


module.exports = {
    SERIAL,
    serial,
    pick,
    check
};
