// ATEN VS0801H (and compatible VS0x01H) RS-232 protocol
//
// 19200 baud, 8N1, no flow control. Commands are terminated with [Enter],
// the switch echoes the command and answers with "Command OK" / "Command incorrect".
//
//   sw i02        switch to input 2 (01-08)
//   sw +  / sw -  next / previous input
//   sw on / off   output on / off
//   swmode default | next | i02 auto | goto on | goto off
//   read          current settings (format not documented, parsed best effort)
//
// One connection per switch (iface.bridge(): ser2net/RS-232-to-TCP adapter, or a SERIAL interface),
// commands are queued, one at a time.
//
// Events:
// - "open" / "close"
// - "status" ({ input, output, mode, goto, raw })  from "read"

const { EventEmitter } = require("events");

const TIMING = {
    // answer of a command ("Command OK"), below the backend command timeout (2s)
    COMMAND_TIMEOUT: 1500,
    // "read" answers with several lines: collect until quiet for
    READ_QUIET: 300,
    READ_TIMEOUT: 2000,
    // reconnect delays in seconds, last one repeats
    RECONNECT: [1, 2, 5, 10, 30, 60],
    // status poll (front panel buttons, IR remote)
    POLL_INTERVAL: 60 * 1000
};

// [Enter]: carriage return; "\r\n" makes some ATEN firmwares answer twice (second, empty command)
const EOL = "\r";

const OK = /command\s+ok/i;
const INCORRECT = /command\s+incorrect/i;


function error(message, code) {
    let err = new Error(message);
    err.code = code;
    return err;
}


/**
 * "read" answer -> status, best effort (the format is not documented)
 * e.g. "Input: port 02  Output: ON  Mode: Next  Goto: OFF"
 */
function parseStatus(text) {

    let str = String(text || "");
    let match = (re) => str.match(re)?.[1] ?? null;

    let input = match(/\b(?:input|in|port|source)\b[^\d\n]{0,12}0*(\d{1,2})\b/i);
    let output = match(/\boutput\b[^\n]{0,12}?\b(on|off)\b/i);
    let mode = match(/\b(?:switch\s*)?mode\b[^\n]{0,12}?\b(default|next|auto)\b/i);
    let goTo = match(/\bgo\s*to\b[^\n]{0,12}?\b(on|off)\b/i);

    return {
        input: input === null ? null : Number(input),
        output: output === null ? null : output.toLowerCase() === "on",
        mode: mode === null ? null : mode.toLowerCase(),
        goto: goTo === null ? null : goTo.toLowerCase() === "on",
        raw: str.trim()
    };

}


class Switch extends EventEmitter {

    /**
     * @param {Object} iface device interface
     * @param {Object} [options]
     */
    constructor(iface, { logger = null, name = null, ports = 8 } = {}) {

        super();

        this.iface = iface;
        this.logger = logger;
        this.name = name || iface?.settings?.host || iface?._id;
        this.ports = ports;

        this.sock = null;
        this.connected = false;
        this.stopped = true;
        this.attempt = 0;
        this.timer = null;
        this.poller = null;

        this.buffer = "";
        this.pending = null;
        this.queue = Promise.resolve();

    }

    start() {

        if (!this.stopped) {
            return;
        }

        this.stopped = false;
        this.connect();

    }

    stop() {

        this.stopped = true;
        clearTimeout(this.timer);
        clearInterval(this.poller);

        this.teardown();

    }

    connect() {

        clearTimeout(this.timer);

        let sock = this.sock = this.iface.bridge();

        let closed = (err) => {

            if (this.sock !== sock) {
                return;
            }

            this.teardown(err);

            if (this.stopped) {
                return;
            }

            let delay = TIMING.RECONNECT[Math.min(this.attempt, TIMING.RECONNECT.length - 1)];
            this.attempt += 1;

            this.timer = setTimeout(() => this.connect(), delay * 1000);

        };

        sock.on("data", (chunk) => this.data(chunk));
        sock.on("error", (err) => {
            this.logger?.debug(`${this.name}: ${err.message}`);
            closed(err);
        });
        sock.on("end", () => closed(null));
        sock.on("close", () => closed(null));

        // the bridge has no "connect" event: first answer = connected
        this.read().then(() => {

            this.attempt = 0;

        }).catch((err) => {

            this.logger?.debug(`${this.name}: no answer to "read": ${err.message}`);

        });

        clearInterval(this.poller);
        this.poller = setInterval(() => {
            if (this.sock === sock) {
                this.read().catch(() => { });
            }
        }, TIMING.POLL_INTERVAL);

    }

    teardown(err = null) {

        clearInterval(this.poller);

        let sock = this.sock;
        this.sock = null;
        this.buffer = "";

        if (this.pending) {
            this.pending.reject(err || error("Connection closed", "ECONNCLOSED"));
            this.pending = null;
        }

        if (sock) {
            sock.removeAllListeners();
            sock.on("error", () => { });
            sock.destroy();
        }

        if (this.connected) {
            this.connected = false;
            this.logger?.debug(`${this.name}: disconnected${err ? ` (${err.message})` : ""}`);
            this.emit("close");
        }

    }

    online() {
        if (!this.connected) {
            this.connected = true;
            this.logger?.debug(`${this.name}: connected`);
            this.emit("open");
        }
    }

    data(chunk) {

        this.buffer += chunk.toString("latin1");

        let pending = this.pending;

        if (!pending) {
            // nothing asked: echo of a front panel action etc.
            this.buffer = "";
            return;
        }

        this.online();

        if (pending.collect) {

            clearTimeout(pending.quiet);
            pending.quiet = setTimeout(() => pending.done(), TIMING.READ_QUIET);
            return;

        }

        if (OK.test(this.buffer)) {
            pending.resolve(this.buffer);
        } else if (INCORRECT.test(this.buffer)) {
            pending.reject(error(`Command "${pending.command}" incorrect`, "EINCORRECT"));
        }

    }

    /**
     * Send a command, wait for "Command OK" (or collect all lines for "read")
     * @returns {Promise<String>} answer
     */
    send(command, { collect = false } = {}) {

        let run = () => new Promise((resolve, reject) => {

            if (!this.sock) {
                return reject(error(`Switch "${this.name}" not connected`, "ENOTCONNECTED"));
            }

            let timer = null;

            let finish = (fn) => (value) => {
                clearTimeout(timer);
                clearTimeout(this.pending?.quiet);
                this.pending = null;
                this.buffer = "";
                fn(value);
            };

            this.buffer = "";

            this.pending = {
                command,
                collect,
                resolve: finish(resolve),
                reject: finish(reject),
                done: () => this.pending.resolve(this.buffer)
            };

            timer = setTimeout(() => {

                if (collect && this.buffer.trim()) {
                    return this.pending?.resolve(this.buffer);
                }

                this.pending?.reject(error(`No answer to "${command}"`, "ETIMEDOUT"));

            }, collect ? TIMING.READ_TIMEOUT : TIMING.COMMAND_TIMEOUT);

            this.sock.write(`${command}${EOL}`);

        });

        let result = this.queue.then(run, run);
        this.queue = result.catch(() => { });

        return result;

    }

    async read() {

        let raw = await this.send("read", { collect: true });
        let status = parseStatus(raw);

        this.logger?.trace(`${this.name}: read: ${JSON.stringify(status.raw)}`);
        this.emit("status", status);

        return status;

    }

    input(port) {

        let n = Number(port);

        if (!Number.isInteger(n) || n < 1 || n > this.ports) {
            return Promise.reject(error(`Input must be 1-${this.ports}`, "EINVALID"));
        }

        return this.send(`sw i${String(n).padStart(2, "0")}`);

    }

    next() {
        return this.send("sw +");
    }

    previous() {
        return this.send("sw -");
    }

    output(on) {
        return this.send(`sw ${on ? "on" : "off"}`);
    }

    /**
     * @param {String} mode "default", "next" or "auto"
     * @param {Number} [port] for "auto"
     */
    mode(mode, port = null) {

        let m = String(mode || "").toLowerCase();

        if (m === "auto") {

            let n = Number(port);

            if (!Number.isInteger(n) || n < 1 || n > this.ports) {
                return Promise.reject(error(`Mode "auto" needs a port 1-${this.ports}`, "EINVALID"));
            }

            return this.send(`swmode i${String(n).padStart(2, "0")} auto`);

        }

        if (m !== "default" && m !== "next") {
            return Promise.reject(error(`Unknown mode "${mode}" (default, next, auto)`, "EINVALID"));
        }

        return this.send(`swmode ${m}`);

    }

    goto(on) {
        return this.send(`swmode goto ${on ? "on" : "off"}`);
    }

}


module.exports = {
    Switch,
    parseStatus,
    TIMING,
    EOL
};
