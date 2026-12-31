/**
 * Minimal TURN-over-TCP server for local E2E only.
 *
 * Why: this VM cell blocks UDP sends (EPERM), so WebRTC host/srflx
 * candidates can never pair between two local pages and every
 * two-page call test hangs in ICE "checking". A TURN relay reached
 * over TCP gives both peers relay candidates; when both allocations
 * live on this server, channel data is forwarded internally between
 * the two TCP connections — no UDP socket is ever opened.
 *
 * Scope: Allocate/Refresh/CreatePermission/ChannelBind/Send/Data,
 * long-term auth (username/password below), IPv4 relay addresses
 * 127.0.0.1:40000+. Not for production; never deployed.
 * Usage: node tests/turn-tcp-server.mjs [port]
 */
import net from "node:net";
import crypto from "node:crypto";

const PORT = Number(process.argv[2] || 3479);
const USERNAME = "simple";
const PASSWORD = "simple-pass";
const REALM = "simple.local";
const MAGIC = 0x2112a442;

let nextRelayPort = 40000;
const allocations = new Map(); // "127.0.0.1:port" -> conn state

function attr(type, value) {
  const pad = (4 - (value.length % 4)) % 4;
  const buf = Buffer.alloc(4 + value.length + pad);
  buf.writeUInt16BE(type, 0);
  buf.writeUInt16BE(value.length, 2);
  value.copy(buf, 4);
  return buf;
}
function xorAddress(ip, port) {
  const buf = Buffer.alloc(8);
  buf[1] = 0x01;
  buf.writeUInt16BE(port ^ 0x2112, 2);
  const parts = ip.split(".").map(Number);
  const magicBytes = [0x21, 0x12, 0xa4, 0x42];
  for (let i = 0; i < 4; i++) buf[4 + i] = parts[i] ^ magicBytes[i];
  return buf;
}
function parseXorAddress(value) {
  const port = value.readUInt16BE(2) ^ 0x2112;
  const magicBytes = [0x21, 0x12, 0xa4, 0x42];
  const ip = [0, 1, 2, 3].map((i) => value[4 + i] ^ magicBytes[i]).join(".");
  return { ip, port };
}
function parseAttrs(buf, offset, length) {
  const attrs = new Map();
  let pos = offset;
  const end = offset + length;
  while (pos + 4 <= end) {
    const type = buf.readUInt16BE(pos);
    const len = buf.readUInt16BE(pos + 2);
    attrs.set(type, buf.subarray(pos + 4, pos + 4 + len));
    pos += 4 + len + ((4 - (len % 4)) % 4);
  }
  return attrs;
}
function longTermKey(username) {
  return crypto.createHash("md5").update(`${username}:${REALM}:${PASSWORD}`).digest();
}
function buildMessage(type, txn, attrBuffers, integrityKey) {
  const body = Buffer.concat(attrBuffers);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length + (integrityKey ? 24 : 0), 2);
  header.writeUInt32BE(MAGIC, 4);
  txn.copy(header, 8);
  if (!integrityKey) return Buffer.concat([header, body]);
  const mac = crypto.createHmac("sha1", integrityKey)
    .update(Buffer.concat([header, body])).digest();
  return Buffer.concat([header, body, attr(0x0008, mac)]);
}
function errorResponse(reqType, txn, code, reason, withAuth) {
  const errVal = Buffer.alloc(4 + reason.length);
  errVal[2] = Math.floor(code / 100);
  errVal[3] = code % 100;
  errVal.write(reason, 4);
  const attrs = [attr(0x0009, errVal)];
  if (withAuth) {
    attrs.push(attr(0x0014, Buffer.from(REALM)));
    attrs.push(attr(0x0015, Buffer.from(crypto.randomBytes(8).toString("hex"))));
  }
  return buildMessage(reqType | 0x0110, txn, attrs, null);
}
function channelData(channel, data) {
  const pad = (4 - (data.length % 4)) % 4;
  const buf = Buffer.alloc(4 + data.length + pad);
  buf.writeUInt16BE(channel, 0);
  buf.writeUInt16BE(data.length, 2);
  data.copy(buf, 4);
  return buf;
}

function forwardToPeer(fromState, peerAddr, data) {
  const peer = allocations.get(`${peerAddr.ip}:${peerAddr.port}`);
  if (!peer || peer.socket.destroyed) return;
  // Prefer the peer's bound channel for our relay address.
  for (const [channel, addr] of peer.channels) {
    if (addr.ip === fromState.relayIp && addr.port === fromState.relayPort) {
      peer.socket.write(channelData(channel, data));
      return;
    }
  }
  const txn = crypto.randomBytes(12);
  peer.socket.write(buildMessage(0x0017, txn, [
    attr(0x0012, xorAddress(fromState.relayIp, fromState.relayPort)),
    attr(0x0013, data),
  ], null));
}

function handleStun(state, msg) {
  const type = msg.readUInt16BE(0);
  const length = msg.readUInt16BE(2);
  const txn = msg.subarray(8, 20);
  const attrs = parseAttrs(msg, 20, length);
  const username = attrs.get(0x0006)?.toString();
  const key = username ? longTermKey(username) : null;

  if (type === 0x0001) { // Binding
    const remote = state.socket.remoteAddress || "127.0.0.1";
    state.socket.write(buildMessage(0x0101, txn, [
      attr(0x0020, xorAddress(remote.replace("::ffff:", ""), state.socket.remotePort || 0)),
    ], null));
    return;
  }
  if (type === 0x0003) { // Allocate
    if (!username || username !== USERNAME) {
      state.socket.write(errorResponse(type, txn, 401, "Unauthorized", true));
      return;
    }
    if (!state.relayPort) {
      state.relayIp = "127.0.0.1";
      state.relayPort = nextRelayPort++;
      allocations.set(`${state.relayIp}:${state.relayPort}`, state);
    }
    const lifetime = Buffer.alloc(4); lifetime.writeUInt32BE(600, 0);
    state.socket.write(buildMessage(0x0103, txn, [
      attr(0x0016, xorAddress(state.relayIp, state.relayPort)),
      attr(0x0020, xorAddress("127.0.0.1", state.socket.remotePort || 0)),
      attr(0x000d, lifetime),
    ], key));
    return;
  }
  if (!state.relayPort) {
    state.socket.write(errorResponse(type, txn, 437, "Allocation Mismatch", false));
    return;
  }
  if (type === 0x0004) { // Refresh
    const lifetime = Buffer.alloc(4); lifetime.writeUInt32BE(600, 0);
    state.socket.write(buildMessage(0x0104, txn, [attr(0x000d, lifetime)], key));
  } else if (type === 0x0008) { // CreatePermission
    state.socket.write(buildMessage(0x0108, txn, [], key));
  } else if (type === 0x0009) { // ChannelBind
    const channel = attrs.get(0x000c)?.readUInt16BE(0);
    const peer = attrs.get(0x0012) && parseXorAddress(attrs.get(0x0012));
    if (channel && peer) state.channels.set(channel, peer);
    state.socket.write(buildMessage(0x0109, txn, [], key));
  } else if (type === 0x0016) { // Send indication
    const peer = attrs.get(0x0012) && parseXorAddress(attrs.get(0x0012));
    const data = attrs.get(0x0013);
    if (peer && data) forwardToPeer(state, peer, Buffer.from(data));
  }
}

const server = net.createServer((socket) => {
  const state = { socket, relayIp: null, relayPort: 0, channels: new Map() };
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 4) return;
      const first = buffer.readUInt16BE(0);
      const length = buffer.readUInt16BE(2);
      const total = 4 + length + ((4 - (length % 4)) % 4);
      if (first >= 0x4000 && first <= 0x7fff) { // ChannelData
        if (buffer.length < total) return;
        const data = Buffer.from(buffer.subarray(4, 4 + length));
        buffer = buffer.subarray(total);
        const peer = state.channels.get(first);
        if (peer) forwardToPeer(state, peer, data);
      } else { // STUN: 20-byte header + length
        const stunTotal = 20 + length;
        if (buffer.length < stunTotal) return;
        const msg = Buffer.from(buffer.subarray(0, stunTotal));
        buffer = buffer.subarray(stunTotal);
        try { handleStun(state, msg); } catch { /* drop malformed */ }
      }
    }
  });
  socket.on("close", () => {
    if (state.relayPort) allocations.delete(`${state.relayIp}:${state.relayPort}`);
  });
  socket.on("error", () => undefined);
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`turn-tcp listening 127.0.0.1:${PORT}`);
});
