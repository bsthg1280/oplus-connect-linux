/**
 * netfix.js - Linux/Wine Network & Hotspot Auto-Recovery helper for O+ Connect
 * Fixes zombie TCP sessions on Wi-Fi <-> Hotspot switches and stale IP probing.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

if (global.__oplusNetfixLoaded) return;
global.__oplusNetfixLoaded = true;

const PIPE_PATH = "\\\\.\\pipe\\dspipc";
const APPDATA = process.env.APPDATA || "C:\\users\\steamuser\\AppData\\Roaming";
const DATA_DIR = path.join(APPDATA, "O+Connect");
const LOG_PATH = path.join(DATA_DIR, "devicespace", "netfix.log");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    fs.appendFileSync(LOG_PATH, line);
  } catch (_) {}
}

function hexToIp(hex) {
  if (!hex || hex.length !== 8) return "";
  return [
    parseInt(hex.slice(6, 8), 16),
    parseInt(hex.slice(4, 6), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(0, 2), 16),
  ].join(".");
}

function getLinuxDefaultNet() {
  try {
    const raw = fs.readFileSync("Z:\\proc\\net\\route", "utf8");
    const lines = raw.trim().split(/\r?\n/).slice(1);
    let best = null;
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 7) continue;
      const [iface, dest, gw, , , , metricStr] = cols;
      if (dest === "00000000" && gw !== "00000000") {
        const metric = parseInt(metricStr, 10) || 0;
        if (!best || metric < best.metric) {
          best = { iface, gatewayIp: hexToIp(gw), metric };
        }
      }
    }
    if (!best) return null;
    const ifaces = os.networkInterfaces();
    const addrs = ifaces[best.iface] || [];
    const v4 = addrs.find((a) => a.family === "IPv4" && !a.internal);
    return {
      iface: best.iface,
      gatewayIp: best.gatewayIp,
      localIp: v4 ? v4.address : "",
    };
  } catch (e) {
    return null;
  }
}

function subnet24(ip) {
  if (!ip) return "";
  const clean = String(ip).split(":")[0].trim();
  const parts = clean.split(".");
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}` : "";
}

function dspGet(reqPath, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (val) => {
      if (!done) {
        done = true;
        resolve(val);
      }
    };
    try {
      const req = http.request(
        { socketPath: PIPE_PATH, path: reqPath, method: "GET", timeout: timeoutMs },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => {
            try {
              finish(JSON.parse(body));
            } catch (_) {
              finish({ status: res.statusCode, raw: body });
            }
          });
        }
      );
      req.on("error", (err) => finish({ error: err.message }));
      req.on("timeout", () => {
        req.destroy();
        finish({ error: "timeout" });
      });
      req.end();
    } catch (err) {
      finish({ error: err.message });
    }
  });
}

function getKnownDevices() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return Array.isArray(cfg.devicesList) ? cfg.devicesList : [];
  } catch (_) {
    return [];
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let lastLocalIp = "";
let lastGatewayIp = "";
let busy = false;
let initialized = false;

async function handleNetworkState(net, isSwitch) {
  if (!net || !net.localIp || !net.gatewayIp) return;
  const curSub = subnet24(net.localIp);

  // Wait for dspipc to be ready
  const ping = await dspGet("/ping", 1000);
  if (!ping || ping.error || (ping.status !== 200 && ping.status !== 0)) {
    return;
  }

  let didDisconnect = false;
  const rem = await dspGet("/get_remote_device?scope=1&params=", 3000);
  if (rem && rem.status === 0 && rem.data) {
    try {
      const dev = typeof rem.data === "string" ? JSON.parse(rem.data) : rem.data;
      const devId = dev && dev.device_id;
      const cType = (dev && dev.connect_type) || 16;
      const devIp = ((dev && dev.lan_ip) || "").split(":")[0];
      const devLocal = ((dev && dev.local_ip) || "").split(":")[0];
      const staleRemote = devIp && subnet24(devIp) !== curSub;
      const staleLocal = devLocal && subnet24(devLocal) !== curSub;

      if (devId && cType !== 8 && (staleRemote || staleLocal)) {
        log(`Stale Wi-Fi session detected: dev=${devId} devIp=${devIp} devLocal=${devLocal} currentLocal=${net.localIp}. Disconnecting cleanly...`);
        const stopParams = Buffer.from(
          JSON.stringify({
            connect_type: cType,
            device_id: devId,
            add_blacklist: 0,
            is_sticky: 0,
          })
        ).toString("base64");
        const stopRes = await dspGet(`/stop_connection?scope=1&params=${stopParams}`, 5000);
        log(`/stop_connection response: ${JSON.stringify(stopRes)}`);
        didDisconnect = true;
        await sleep(1500);
      }
    } catch (e) {
      log(`parse get_remote_device error: ${e.message}`);
    }
  }

  if (isSwitch || didDisconnect) {
    const devs = getKnownDevices();
    if (devs.length > 0) {
      const probeList = devs.map((d) => ({
        deviceId: d.deviceId,
        deviceName: d.deviceName,
        deviceType: d.deviceType || 8,
        ip: net.gatewayIp,
      }));
      const pEncoded = Buffer.from(encodeURIComponent(JSON.stringify(probeList))).toString("base64");
      const pRes = await dspGet(`/probe_devices?scope=1&params=${pEncoded}`, 3000);
      log(`Probed gateway ${net.gatewayIp}: ${JSON.stringify(pRes)}`);
    }
    const qRes = await dspGet(`/discovery_query?scope=1&params=eyJpcyI6NX0=`, 3000);
    log(`Triggered discovery_query(5): ${JSON.stringify(qRes)}`);

    // If still not connected after 3s on a new network/hotspot, proactively try request_connection to gateway
    if (devs.length > 0) {
      await sleep(3000);
      const checkRem = await dspGet("/get_remote_device?scope=1&params=", 2000);
      const alreadyConnected = checkRem && checkRem.status === 0 && checkRem.data && checkRem.data !== "{}";
      if (!alreadyConnected) {
        const d = devs[0];
        const reqParams = Buffer.from(
          JSON.stringify({
            device_id: d.deviceId,
            device_name: d.deviceName,
            connect_type: d.connectType || 16,
            ip: net.gatewayIp,
            is_same_account: d.isSameAccount !== false,
            device_type: d.deviceType || 8,
          })
        ).toString("base64");
        const rRes = await dspGet(`/request_connection?scope=1&params=${reqParams}`, 3000);
        log(`Proactive request_connection to gateway ${net.gatewayIp}: ${JSON.stringify(rRes)}`);
      } else {
        log(`Auto-connected on ${net.localIp} -> ${checkRem.data}`);
      }
    }
  }
}

log("netfix.js initialized");

setInterval(async () => {
  if (busy) return;
  const net = getLinuxDefaultNet();
  if (!net || !net.localIp) return;

  if (!initialized) {
    // Wait until dspipc is alive before marking initialized
    const ping = await dspGet("/ping", 500);
    if (!ping || ping.error || (ping.status !== 200 && ping.status !== 0)) return;
    initialized = true;
    lastLocalIp = net.localIp;
    lastGatewayIp = net.gatewayIp;
    log(`Initial network: iface=${net.iface} local=${net.localIp} gw=${net.gatewayIp}`);
    busy = true;
    try {
      await handleNetworkState(net, false);
    } finally {
      busy = false;
    }
    return;
  }

  if (net.localIp !== lastLocalIp || net.gatewayIp !== lastGatewayIp) {
    const prev = `${lastLocalIp}/${lastGatewayIp}`;
    lastLocalIp = net.localIp;
    lastGatewayIp = net.gatewayIp;
    log(`Network changed: ${prev} -> ${net.localIp}/${net.gatewayIp} (${net.iface})`);
    busy = true;
    try {
      await sleep(1200);
      await handleNetworkState(net, true);
    } finally {
      busy = false;
    }
  }
}, 2000);
