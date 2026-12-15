// Fake ATEN VS0801H behind a RS-232-to-TCP adapter (ser2net): line based, echo + "Command OK"

const net = require("net");

class FakeSwitch {

    constructor({ ports = 8 } = {}) {
        this.ports = ports;
        this.input = 1;
        this.output = true;
        this.mode = "Next";
        this.goto = false;
        this.received = [];
        this.clients = new Set();
        this.server = net.createServer((sock) => this.connection(sock));
    }

    listen() {
        return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => {
            this.port = this.server.address().port;
            resolve(this);
        }));
    }

    close() {
        return new Promise((resolve) => {
            this.clients.forEach((s) => s.destroy());
            this.server.close(() => resolve());
        });
    }

    drop() {
        this.clients.forEach((s) => s.destroy());
    }

    connection(sock) {

        this.clients.add(sock);
        sock.on("close", () => this.clients.delete(sock));
        sock.on("error", () => { });

        let buffer = "";

        sock.on("data", (chunk) => {

            buffer += chunk.toString();

            let lines = buffer.split("\r");
            buffer = lines.pop();

            lines.map((l) => l.replace(/^\n/, "").trim()).filter(Boolean).forEach((line) => {
                this.received.push(line);
                this.command(sock, line);
            });

        });

    }

    command(sock, line) {

        let ok = () => sock.write(`${line}\r\nCommand OK\r\n`);
        let m = null;

        if (line === "read") {
            // answer in two chunks, like a slow serial line
            let text = `read\r\nInput: port ${String(this.input).padStart(2, "0")}\r\nOutput: ${this.output ? "ON" : "OFF"}\r\n`;
            sock.write(text);
            setTimeout(() => sock.write(`Mode: ${this.mode}\r\nGoto: ${this.goto ? "ON" : "OFF"}\r\nF/W: V1.0.069\r\n`), 50);
            return;
        }

        if ((m = line.match(/^sw i(\d{2})$/)) && Number(m[1]) >= 1 && Number(m[1]) <= this.ports) {
            this.input = Number(m[1]);
            return ok();
        }

        if (line === "sw +" || line === "sw -") {
            this.input = ((this.input - 1 + (line === "sw +" ? 1 : -1) + this.ports) % this.ports) + 1;
            return ok();
        }

        if (line === "sw on" || line === "sw off") {
            this.output = line === "sw on";
            return ok();
        }

        if ((m = line.match(/^swmode (default|next)$/))) {
            this.mode = m[1] === "next" ? "Next" : "Default";
            return ok();
        }

        if ((m = line.match(/^swmode i(\d{2}) auto$/))) {
            this.mode = "Auto";
            return ok();
        }

        if ((m = line.match(/^swmode goto (on|off)$/))) {
            this.goto = m[1] === "on";
            return ok();
        }

        sock.write(`${line}\r\nCommand incorrect\r\n`);

    }

}

module.exports = { FakeSwitch };
