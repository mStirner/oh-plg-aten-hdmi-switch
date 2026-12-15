# Introduction
ATEN HDMI switch integration for OpenHaus via RS-232, written for the **VS0801H** (8 ports).
Other ATEN switches with the same `sw iXX` command set (e.g. VS0401H, VS0201H) should work, the number of inputs is set by a label.

- Select input (dropdown HDMI 1-8), next/previous input
- Output on/off
- Switch mode (Default, Next, Auto with priority port) and "Go To"
- Status (input, output, mode) via the `read` command: after connecting, after next/previous and every 60s
- One connection per switch, commands are queued (one at a time), reconnect with backoff

# Connection
The switch has a RS-232 port (DB-9 female), **19200 baud, 8N1, no flow control**. Use a straight serial cable ("modem cable", 1:1).

The OpenHaus connector does not support serial ports (yet). The plugin uses `iface.bridge()`, so the switch is connected
through a RS-232-to-TCP bridge in the network:

- **ser2net** on a Raspberry Pi/Linux box with a USB-RS232 adapter, e.g. `/etc/ser2net.yaml` (ser2net 4.x):
  ```yaml
  connection: &aten
    accepter: tcp,4001
    enable: on
    connector: serialdev,/dev/ttyUSB0,19200n81,local
    options:
      kickolduser: true
  ```
- **socat** works as well (no config file, but only one client at a time, see below):
  ```sh
  socat TCP-LISTEN:4001,reuseaddr,keepalive,keepidle=10,keepintvl=10,keepcnt=3 \
        FILE:/dev/ttyUSB0,b19200,cs8,parenb=0,cstopb=0,clocal=1,crtscts=0,ixon=0,ixoff=0,rawer
  ```
  Without `fork`, socat exits when the connection closes, so run it as a service that restarts:
  ```ini
  # /etc/systemd/system/aten-socat.service
  [Unit]
  Description=ATEN HDMI switch RS-232 <-> TCP 4001
  After=network-online.target

  [Service]
  ExecStart=/usr/bin/socat TCP-LISTEN:4001,reuseaddr,keepalive,keepidle=10,keepintvl=10,keepcnt=3 FILE:/dev/ttyUSB0,b19200,cs8,parenb=0,cstopb=0,clocal=1,crtscts=0,ixon=0,ixoff=0,rawer
  Restart=always
  RestartSec=1

  [Install]
  WantedBy=multi-user.target
  ```
  `fork` would let several processes open the serial port at the same time, don't use it. The keepalive options drop dead connections
  (e.g. after a power loss of the OpenHaus host), otherwise socat blocks new connections until TCP gives up; ser2net has `kickolduser` for this.
  Older socat versions (< 1.7.4) use `raw,echo=0` instead of `rawer`.
- or a RS-232-to-Ethernet adapter (USR-TCP232, Moxa NPort, …) in "TCP server" mode, 19200 8N1

If ser2net/socat runs on the same machine as the connector, use `127.0.0.1` as host (the connector opens the TCP connection).

## Serial interface (for later use)
The device can also have a `SERIAL` interface with the switch settings (19200 baud, cs8, no parity, 1 stop bit, no flow control).
It is used only when there is no ETHERNET interface, so it can be added now and takes over once the connector supports serial ports
(today neither the connector nor `iface.bridge()` can open a serial port). The plugin warns when the settings differ (the backend default is 9600 baud).

```json
{
   "type": "SERIAL",
   "settings": {
      "device": "/dev/ttyUSB0",
      "baudRate": 19200,
      "dataBits": 8,
      "stopBits": 1,
      "parity": "none",
      "rtscts": false,
      "xon": false,
      "xoff": false,
      "xany": false
   },
   "description": "ATEN RS-232 (19200 8N1)"
}
```

Use a stable path like `/dev/serial/by-id/usb-…` instead of `/dev/ttyUSB0` if there is more than one USB-serial adapter.

# Device
Add the device by hand (there is no discovery for serial devices), with the ETHERNET interface for today and the SERIAL interface for later:

```json
{
   "name": "HDMI Switch",
   "interfaces": [{
      "type": "ETHERNET",
      "settings": {
         "socket": "tcp",
         "host": "192.168.2.50",
         "port": 4001
      }
   }, {
      "type": "SERIAL",
      "settings": {
         "device": "/dev/ttyUSB0",
         "baudRate": 19200,
         "dataBits": 8,
         "stopBits": 1,
         "parity": "none"
      }
   }],
   "labels": [
      "aten=true",
      "hdmi-switch=8"
   ]
}
```

- `aten=true`: handled by this plugin
- `hdmi-switch=<n>`: number of inputs (default 8)
- Interface: ETHERNET (tcp) is used first, SERIAL only without ETHERNET. To switch over later, remove the ETHERNET interface and restart the plugin.

The endpoint is created automatically, its commands point to the interface in use. Disabled devices (`enabled: false`) are not connected; commands fail with `EDISABLED`.

# Endpoint
| Command | Alias | Params | RS-232 |
|---|---|---|---|
| Input | `INPUT` | `input` (dropdown `1`-`8`) | `sw i02` |
| Next input | `NEXT` | | `sw +` |
| Previous input | `PREVIOUS` | | `sw -` |
| Output on / off | `OUTPUT_ON` / `OUTPUT_OFF` | | `sw on` / `sw off` |
| Switch mode | `MODE` | `mode` (`default`, `next`, `auto`), `port` (for `auto`) | `swmode default`, `swmode next`, `swmode i02 auto` |
| Go To on / off | `GOTO_ON` / `GOTO_OFF` | | `swmode goto on` / `off` |

| State | Alias | Type |
|---|---|---|
| Input | `INPUT` | number (1-8) |
| Output | `OUTPUT` | boolean |
| Switch mode | `MODE` | string (`default`, `next`, `auto`) |
| Go To | `GOTO` | boolean |

A command succeeds when the switch answers `Command OK` (timeout 1.5s), `Command incorrect` → error `EINCORRECT`.

**Note:** the answer format of `read` is not documented by ATEN. The plugin parses it best effort (`Input: port 02`, `Output: ON`, …).
If the states stay empty, the raw answer is logged at trace level (`read: "…"`), please send it so the parser can be adjusted.
`INPUT`/`OUTPUT`/`MODE`/`GOTO` are also set after successful commands, independent of `read`.

The command terminator is `\r` (`EOL` in `lib/switch.js`).

# Development
Add plugin item via HTTP API:<br />
[PUT] `http://{{HOST}}:{{PORT}}/api/plugins/`
```json
{
   "name": "ATEN HDMI Switch",
   "version": "1.0.1",
   "intents": [
      "devices",
      "endpoints"
   ],
   "uuid": "c9d44c54-2f7d-4d3b-b69f-468d1edc7381"
}
```

Mount the source code into the backend plugins folder
```sh
sudo mount --bind ~/projects/OpenHaus/plugins/oh-plg-aten-hdmi-switch/ ~/projects/OpenHaus/backend/plugins/c9d44c54-2f7d-4d3b-b69f-468d1edc7381/
```

Tests (fake switch over TCP like ser2net, real backend item classes, no database):
```sh
OH_BACKEND=~/projects/OpenHaus/backend npm test
```

References: VS0801H user manual (RS-232 Serial Interface, p. 16-21), VS0801H RS-232 Control Tool manual.
