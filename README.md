# ESP32 Robot Arm Controller

A manual web dashboard and ESP32 firmware for controlling four robot-arm joints over MQTT. The browser connects to HiveMQ Cloud with MQTT over secure WebSockets (WSS); the ESP32 uses MQTT over verified TLS. The dashboard does not move the arm on page load or reconnect.

> **Safety:** This is hobby control software, not a safety-rated system. The website's pause button only prevents that page from sending future commands; it cannot stop a servo already moving. Provide a reachable physical power disconnect, keep people clear during tests, and never rely on network software as an emergency stop.

## Architecture

```text
┌─────────────────────┐     MQTT over WSS / TLS      ┌─────────────────┐
│ Browser dashboard   │ ─── robot-arm/my-arm/cmd ──▶ │                 │
│ GitHub Pages + Vite │ ◀─ robot-arm/my-arm/status ── │  HiveMQ Cloud   │
└─────────────────────┘                               └────────┬────────┘
                                                              │ MQTT/TLS
                                                              ▼
                                                   ┌────────────────────┐
                                                   │ ESP32 DevKit       │
                                                   │ calibration gate   │
                                                   │ physical re-arm    │
                                                   └───────┬────────────┘
                                                           │ PWM
                                                   four servos / arm
```

The command schema is shared by the browser and firmware:

```json
{"joint":"shoulder","angle":90}
```

The command topic is `robot-arm/my-arm/cmd`; the status topic is `robot-arm/my-arm/status`. Movement commands use QoS 0 and are never retained. The ESP32 publishes retained online state and configures a retained offline Last Will; movement and error statuses are non-retained. Status examples:

```json
{"type":"connection","state":"online"}
{"type":"movement","joint":"shoulder","angle":90,"result":"accepted"}
{"type":"error","message":"Movement rejected: physical arm interlock is not armed."}
```

## Hardware requirements

- ESP32 DevKit and a computer with Arduino IDE or Arduino CLI.
- Four hobby servo motors appropriate for the arm mechanics.
- A separate regulated servo power supply sized for the servos' **stall current**.
- A physical, normally-open arm-enable switch/button wired to the configured firmware input.
- A physical power disconnect for the servo supply.
- HiveMQ Cloud account with separate browser and device MQTT credentials.

### Wiring

Use the GPIO definitions in `firmware/robot_arm/robot_arm.ino` and match them to your board. The starting pin assignments are configurable examples; verify your ESP32 board pinout and avoid pins that affect boot, flash, or other peripherals.

| Signal | Example GPIO |
| --- | ---: |
| Base servo signal | 13 |
| Shoulder servo signal | 14 |
| Elbow servo signal | 25 |
| Gripper servo signal | 26 |
| Arm-enable input | 33 |

Connect each servo's signal to its configured GPIO. Power servos from the external supply, **not** from the ESP32 3.3 V pin. Connect the external supply ground to ESP32 ground so the PWM signal has a common reference. Verify voltage, current capacity, polarity, connector ratings, and wiring before connecting servos. Put the physical power disconnect in the servo supply path. Do not connect or disconnect servo power while the arm is under load.

Wire the arm-enable switch between GPIO 33 (or your configured input pin) and ground. The firmware uses `INPUT_PULLUP`: open/high means disarmed; a low/closed state arms only after the firmware has observed the switch open since that MQTT connection. Every Wi-Fi/MQTT reconnection requires this physical release-then-press sequence again. This interlock is supplementary protection, not an emergency stop.

## Servo calibration and safe testing

The four mechanical ranges are **not assumed to be identical or safe at 0–180 degrees**. The browser starts without configured limits. Set a measured min/max for each joint in the dashboard and set firmware values independently in `robot_arm.ino`; do not copy example ranges from another arm.

1. Secure the frame, remove payloads, and keep hands clear. Keep the physical servo power disconnect open while configuring.
2. With the servo horn/linkage disconnected where practical, determine a conservative pulse/angle range for each exact actuator and mechanism. Check for collisions and cable strain throughout the intended travel.
3. Configure each joint's browser min/max and home angle. Explicitly confirm the home pose only after checking the assembled mechanism physically.
4. Configure each firmware min/max and set `SERVO_CALIBRATION_CONFIRMED` to `true` only after completing the physical calibration. The default firmware configuration is uncalibrated and rejects movement.
5. Test one joint at a time at low load with a hand on the physical supply disconnect. Stop immediately for binding, unexpected travel, overheating, or unstable power.
6. Only then enable the arm switch and test saved poses. Any limit change in the browser clears its home confirmation and requires you to confirm again.

The dashboard's home action and position replay each send four individual commands in sequence. Ensure the entire pose is safe; sequence timing does not make a pose mechanically safe. Browser calibration settings and saved angles are local convenience settings, not a substitute for matching firmware limits.

## HiveMQ Cloud setup

1. Create a HiveMQ Cloud cluster and note its hostname and TLS endpoints. Do not put credentials in this repository.
2. Create separate restricted credentials for the browser and ESP32. Give each only the minimum permissions it needs:
   - Browser: publish to `robot-arm/my-arm/cmd`, subscribe to `robot-arm/my-arm/status`.
   - ESP32: subscribe to `robot-arm/my-arm/cmd`, publish to `robot-arm/my-arm/status` (including retained connection state).
3. Enable secure WebSockets on the cluster. Enter the cluster hostname in the dashboard; the default WSS port is `8884` and path is `/mqtt`. Confirm the values in your HiveMQ console.
4. Find the broker's trusted CA certificate chain from the broker/provider's official documentation. Use the correct CA for the hostname and avoid self-signed or unverified TLS workarounds.

The browser asks for its own username and password at connection time. The app keeps them in page memory only and clears the password field on disconnect; it never writes credentials to localStorage/sessionStorage. As with any public website, credentials entered into a compromised browser or machine may be exposed. A public Pages site cannot conceal a broker password embedded in JavaScript. Never embed credentials in source or build-time variables. Use narrowly scoped, revocable accounts and consider a trusted private network or a backend proxy if public browser access is not acceptable. Do not expose administrative broker credentials to the browser.

## Firmware configuration

Install the Arduino IDE, select your ESP32 board, then install these libraries through Library Manager:

- ESP32Servo
- PubSubClient
- ArduinoJson (version 6.x)

Wi-Fi and broker secrets are excluded from Git:

```sh
cd firmware/robot_arm
cp -n secrets.example.h secrets.h
```

Edit the local `secrets.h` with your Wi-Fi SSID/password, broker hostname, **device-only** MQTT username/password, and the trusted broker CA PEM certificate. `cp -n` leaves an existing secrets file untouched. The checked-in example contains empty values, not fabricated credentials or a fake certificate. The firmware refuses to connect without these values and a valid PEM certificate, and synchronizes network time before TLS verification. Never commit `secrets.h`.

In `robot_arm.ino`, verify/configure the GPIOs and per-joint `*_MIN_ANGLE` / `*_MAX_ANGLE` values for your hardware. They default to an invalid sentinel and movement is rejected until all four have valid limits and `SERVO_CALIBRATION_CONFIRMED` is explicitly set to `true`. The firmware only attaches a servo when a valid command is accepted; it does not home or write any servo position at boot.

### TLS certificate

Copy the CA certificate PEM from the official broker documentation into `BROKER_CA_CERT` in the ignored `secrets.h`, including the `BEGIN CERTIFICATE` / `END CERTIFICATE` lines. Do not call `setInsecure()` or disable certificate validation. A certificate/hostname mismatch should fail closed; verify the broker hostname, certificate chain, and ESP32 clock/time configuration when troubleshooting TLS.

### Upload and test the ESP32

1. Install the libraries listed above and add your local `secrets.h`.
2. Configure and physically calibrate each joint. Leave `SERVO_CALIBRATION_CONFIRMED` false until calibration is complete.
3. Connect the board over USB, select the correct ESP32 board and serial port in Arduino IDE, and open `firmware/robot_arm/robot_arm.ino`.
4. Compile and upload. Open Serial Monitor at **115200 baud** and verify Wi-Fi/MQTT/TLS diagnostics.
5. With servo power disconnected, verify the broker connection and status topic. Configure the dashboard with the browser-only credentials.
6. Perform the safe calibration procedure above. Then connect servo power, release and press the arm-enable switch after each MQTT connection, and issue one small, in-range command at a time.

## Frontend

Requirements: Node.js 20 or later and npm.

```sh
npm install
npm run dev
npm test
npm run build
```

The app is built with Vite, vanilla JavaScript/CSS, and MQTT.js. No connection or movement occurs until a user connects and sends a command. Slider updates are throttled; reconnecting never replays a command. Broker credentials are not persisted. Calibration and saved angle presets may be stored in this browser's localStorage; they contain no credentials.

## GitHub Pages deployment

The GitHub Actions workflow at `.github/workflows/deploy.yml` builds and deploys `dist/` on pushes to `main` and on manual workflow dispatch. Vite reads the actual repository name from `GITHUB_REPOSITORY` to set the project-subpath base, so the build is suitable for `https://leokhai17-coder.github.io/esp32-robot-arm/`.

To enable deployment:

1. Push the project to the repository's `main` branch.
2. In GitHub, open **Settings → Pages**.
3. Under **Build and deployment**, choose **GitHub Actions** as the source. Do not select branch deployment; the workflow publishes the built `dist/` directory.
4. Open **Actions** and verify the `Deploy GitHub Pages` workflow completes successfully.

The workflow requests only `contents: read`, `pages: write`, and `id-token: write`, and uses the `github-pages` deployment environment.

## Troubleshooting

- **Browser does not connect:** Check the broker hostname, WSS port (`8884` by default), path (`/mqtt` by default), secure WebSockets availability, browser credentials, and HiveMQ ACLs. The app accepts a hostname only, not a URL.
- **Connection works but no movement:** Check the device's serial log, its separate MQTT ACL, calibration confirmation and per-joint limits, physical re-arm sequence, topic names, and servo power. Movement is not published while the browser is disconnected or paused.
- **Status is missing:** Confirm ESP32 publish and browser subscribe permissions on `robot-arm/my-arm/status`; inspect the broker's client/session view.
- **ESP32 TLS fails:** Check the broker hostname, official CA chain, PEM formatting, NTP/time connectivity, and TLS compatibility. Never bypass certificate verification.
- **Servo jitters, resets the board, or overheats:** Disconnect servo power. Check the dedicated supply's voltage and stall-current capacity, shared ground, wiring, mechanical binding, and the actuator's actual safe travel.
- **Pages shows a 404:** Confirm Pages source is **GitHub Actions**, the workflow succeeded, and the Vite base path uses the repository name.

## Project layout

```text
.
├── index.html
├── package.json
├── vite.config.js
├── src/
│   ├── main.js
│   ├── mqtt.js
│   ├── robot.js
│   └── style.css
├── test/
│   └── robot.test.js
├── firmware/
│   └── robot_arm/
│       ├── robot_arm.ino
│       ├── secrets.example.h
│       └── .gitignore
└── .github/
    └── workflows/
        └── deploy.yml
```
