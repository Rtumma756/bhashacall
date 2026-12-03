#!/bin/sh
# Dev stack for the Playwright local project: a local PeerJS
# signaling server + the Next dev server pointed at it.
#
# Why: the build VM's egress proxy blocks WebSocket tunnels to the
# PeerJS public cloud (0.peerjs.com), so two pages in the VM can
# never complete signaling against the cloud. A local PeerServer
# exercises the exact same app code (createPeer / getPeerConfig)
# with signaling on localhost; media still goes over real WebRTC
# (host candidates — both pages are on the same machine).
# Production is untouched: with no PEER_* env the app defaults to
# the PeerJS cloud.
cd "$(dirname "$0")/.." || exit 1
npx peerjs --port 9000 --path / > /tmp/justalk-peer.log 2>&1 &
PEER_PID=$!
PEER_HOST=localhost PEER_PORT=9000 PEER_PATH=/ PEER_SECURE=false npm run dev > /tmp/justalk-dev.log 2>&1 &
DEV_PID=$!
trap 'kill $PEER_PID $DEV_PID 2>/dev/null; wait 2>/dev/null' INT TERM EXIT
wait $DEV_PID
