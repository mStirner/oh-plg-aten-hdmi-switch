// Endpoint of an ATEN HDMI switch
//
// States:   INPUT (number, 1-n), OUTPUT (boolean), MODE (string), GOTO (boolean)
// Commands: INPUT (param "input", dropdown HDMI 1-n), NEXT, PREVIOUS, OUTPUT_ON, OUTPUT_OFF,
//           MODE (param "mode": default/next/auto, "port" for auto), GOTO_ON, GOTO_OFF

function definition(device, ports = 8, iface = device.interfaces[0]) {

    iface = iface._id;
    let list = Array.from({ length: ports }, (_, i) => ({ name: `HDMI ${i + 1}`, value: String(i + 1) }));

    return {
        name: device.name,
        device: device._id,
        icon: "fa-solid fa-shuffle",
        labels: ["aten=true"],
        states: [
            { name: "Input", alias: "INPUT", type: "number", min: 1, max: ports },
            { name: "Output", alias: "OUTPUT", type: "boolean" },
            { name: "Switch mode", alias: "MODE", type: "string" },
            { name: "Go To", alias: "GOTO", type: "boolean" }
        ],
        commands: [{
            name: "Input",
            alias: "INPUT",
            icon: "fa-solid fa-right-to-bracket",
            interface: iface,
            params: [{ key: "input", type: "string", enum: list }]
        }, {
            name: "Next input",
            alias: "NEXT",
            icon: "fa-solid fa-forward",
            interface: iface
        }, {
            name: "Previous input",
            alias: "PREVIOUS",
            icon: "fa-solid fa-backward",
            interface: iface
        }, {
            name: "Output on",
            alias: "OUTPUT_ON",
            icon: "fa-solid fa-display",
            interface: iface
        }, {
            name: "Output off",
            alias: "OUTPUT_OFF",
            icon: "fa-solid fa-power-off",
            interface: iface
        }, {
            name: "Switch mode",
            alias: "MODE",
            icon: "fa-solid fa-sliders",
            interface: iface,
            params: [{
                key: "mode",
                type: "string",
                enum: [
                    { name: "Default (no auto switching)", value: "default" },
                    { name: "Next (new source)", value: "next" },
                    { name: "Auto (priority port)", value: "auto" }
                ]
            }, {
                key: "port",
                type: "string",
                enum: list
            }]
        }, {
            name: "Go To on",
            alias: "GOTO_ON",
            icon: "fa-solid fa-arrows-turn-right",
            interface: iface
        }, {
            name: "Go To off",
            alias: "GOTO_OFF",
            icon: "fa-solid fa-ban",
            interface: iface
        }]
    };

}


module.exports = {
    definition
};
